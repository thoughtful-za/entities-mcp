import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  DynamoRecords,
  DynamoRegistry,
  ensureRegistryTable,
} from "../src/store/dynamodb.ts";
import type { EntityRecord } from "../src/types.ts";

// Full DynamoDB reserved-word list from
// https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/ReservedWords.html
// Matching is case-insensitive.
const DYNAMODB_RESERVED_WORDS = new Set(
  `
  ABORT ABSOLUTE ACTION ADD AFTER AGENT AGGREGATE ALL ALLOCATE ALTER ANALYZE AND ANY
  ARCHIVE ARE ARRAY AS ASC ASCII ASENSITIVE ASSERTION ASYMMETRIC AT ATOMIC ATTACH
  ATTRIBUTE AUTH AUTHORIZATION AUTHORIZE AUTO AVG BACK BACKUP BASE BATCH BEFORE BEGIN
  BETWEEN BIGINT BINARY BIT BLOB BLOCK BOOLEAN BOTH BREADTH BUCKET BULK BY BYTE CALL
  CALLED CALLING CAPACITY CASCADE CASCADED CASE CAST CATALOG CHAR CHARACTER CHECK CLASS
  CLOB CLOSE CLUSTER CLUSTERED CLUSTERING CLUSTERS COALESCE COLLATE COLLATION COLLECTION
  COLUMN COLUMNS COMBINE COMMENT COMMIT COMPACT COMPILE COMPRESS CONDITION CONFLICT
  CONNECT CONNECTION CONSISTENCY CONSISTENT CONSTRAINT CONSTRAINTS CONSTRUCTOR CONSUMED
  CONTINUE CONVERT COPY CORRESPONDING COUNT COUNTER CREATE CROSS CUBE CURRENT CURSOR
  CYCLE DATA DATABASE DATE DATETIME DAY DEALLOCATE DEC DECIMAL DECLARE DEFAULT
  DEFERRABLE DEFERRED DEFINE DEFINED DEFINITION DELETE DELIMITED DEPTH DEREF DESC
  DESCRIBE DESCRIPTOR DETACH DETERMINISTIC DIAGNOSTICS DIRECTORIES DISABLE DISCONNECT
  DISTINCT DISTRIBUTE DO DOMAIN DOUBLE DROP DUMP DURATION DYNAMIC EACH ELEMENT ELSE
  ELSEIF EMPTY ENABLE END EQUAL EQUALS ERROR ESCAPE ESCAPED EVAL EVALUATE EXCEEDED
  EXCEPT EXCEPTION EXCEPTIONS EXCLUSIVE EXEC EXECUTE EXISTS EXIT EXPLAIN EXPLODE EXPORT
  EXPRESSION EXTENDED EXTERNAL EXTRACT FAIL FALSE FAMILY FETCH FIELDS FILE FILTER
  FILTERING FINAL FINISH FIRST FIXED FLATTERN FLOAT FOR FORCE FOREIGN FORMAT FORWARD
  FOUND FREE FROM FULL FUNCTION FUNCTIONS GENERAL GENERATE GET GLOB GLOBAL GO GOTO
  GRANT GREATER GROUP GROUPING HANDLER HASH HAVE HAVING HEAP HIDDEN HOLD HOUR
  IDENTIFIED IDENTITY IF IGNORE IMMEDIATE IMPORT IN INCLUDING INCLUSIVE INCREMENT
  INCREMENTAL INDEX INDEXED INDEXES INDICATOR INFINITE INITIALLY INLINE INNER INNTER
  INOUT INPUT INSENSITIVE INSERT INSTEAD INT INTEGER INTERSECT INTERVAL INTO
  INVALIDATE IS ISOLATION ITEM ITEMS ITERATE JOIN KEY KEYS LAG LANGUAGE LARGE LAST
  LATERAL LEAD LEADING LEAVE LEFT LENGTH LESS LEVEL LIKE LIMIT LIMITED LINES LIST LOAD
  LOCAL LOCALTIME LOCALTIMESTAMP LOCATION LOCATOR LOCK LOCKS LOG LOGED LONG LOOP LOWER
  MAP MATCH MATERIALIZED MAX MAXLEN MEMBER MERGE METHOD METRICS MIN MINUS MINUTE
  MISSING MOD MODE MODIFIES MODIFY MODULE MONTH MULTI MULTISET NAME NAMES NATIONAL
  NATURAL NCHAR NCLOB NEW NEXT NO NONE NOT NULL NULLIF NUMBER NUMERIC OBJECT OF
  OFFLINE OFFSET OLD ON ONLINE ONLY OPAQUE OPEN OPERATOR OPTION OR ORDER ORDINALITY
  OTHER OTHERS OUT OUTER OUTPUT OVER OVERLAPS OVERRIDE OWNER PAD PARALLEL PARAMETER
  PARAMETERS PARTIAL PARTITION PARTITIONED PARTITIONS PATH PERCENT PERCENTILE
  PERMISSION PERMISSIONS PIPE PIPELINED PLAN POOL POSITION PRECISION PREPARE PRESERVE
  PRIMARY PRIOR PRIVATE PRIVILEGES PROCEDURE PROCESSED PROJECT PROJECTION PROPERTY
  PROVISIONING PUBLIC PUT QUERY QUIT QUORUM RAISE RANDOM RANGE RANK RAW READ READS
  REAL REBUILD RECORD RECURSIVE REDUCE REF REFERENCE REFERENCES REFERENCING REGEXP
  REGION REINDEX RELATIVE RELEASE REMAINDER RENAME REPEAT REPLACE REQUEST RESET
  RESIGNAL RESOURCE RESPONSE RESTORE RESTRICT RESULT RETURN RETURNING RETURNS REVERSE
  REVOKE RIGHT ROLE ROLES ROLLBACK ROLLUP ROUTINE ROW ROWS RULE RULES SAMPLE SATISFIES
  SAVE SAVEPOINT SCAN SCHEMA SCOPE SCROLL SEARCH SECOND SECTION SEGMENT SEGMENTS
  SELECT SELF SEMI SENSITIVE SEPARATE SEQUENCE SERIALIZABLE SESSION SET SETS SHARD
  SHARE SHARED SHORT SHOW SIGNAL SIMILAR SIZE SKEWED SMALLINT SNAPSHOT SOME SOURCE
  SPACE SPACES SPARSE SPECIFIC SPECIFICTYPE SPLIT SQL SQLCODE SQLERROR SQLEXCEPTION
  SQLSTATE SQLWARNING START STATE STATIC STATUS STORAGE STORE STORED STREAM STRING
  STRUCT STYLE SUB SUBMULTISET SUBPARTITION SUBSTRING SUBTYPE SUM SUPER SYMMETRIC
  SYNONYM SYSTEM TABLE TABLESAMPLE TEMP TEMPORARY TERMINATED TEXT THAN THEN
  THROUGHPUT TIME TIMESTAMP TIMEZONE TINYINT TO TOKEN TOTAL TOUCH TRAILING
  TRANSACTION TRANSFORM TRANSLATE TRANSLATION TREAT TRIGGER TRIM TRUE TRUNCATE TTL
  TUPLE TYPE UNDER UNDO UNION UNIQUE UNIT UNKNOWN UNLOGGED UNNEST UNPROCESSED
  UNSIGNED UNTIL UPDATE UPPER URL USAGE USE USER USERS USING UUID VACUUM VALUE VALUED
  VALUES VARCHAR VARIABLE VARIANCE VARINT VARYING VIEW VIEWS VIRTUAL VOID WAIT WHEN
  WHENEVER WHERE WHILE WINDOW WITH WITHIN WITHOUT WORK WRAPPED WRITE YEAR ZONE
  `
    .trim()
    .split(/\s+/),
);

const EXPRESSION_FIELDS = [
  "UpdateExpression",
  "ConditionExpression",
  "KeyConditionExpression",
  "FilterExpression",
  "ProjectionExpression",
] as const;

const DYNAMODB_FUNCTIONS = new Set([
  "attribute_exists",
  "attribute_not_exists",
  "attribute_type",
  "begins_with",
  "contains",
  "size",
]);

const UPDATE_CLAUSES = new Set(["SET", "REMOVE", "ADD", "DELETE"]);
const CONDITION_KEYWORDS = new Set(["AND", "OR", "NOT", "BETWEEN", "IN"]);

type ExpressionKind = (typeof EXPRESSION_FIELDS)[number];

interface CapturedExpression {
  kind: ExpressionKind;
  expression: string;
  source: string;
}

function tokenize(expression: string): string[] {
  return expression.match(/#[A-Za-z0-9_]+|:[A-Za-z0-9_]+|[A-Za-z_][A-Za-z0-9_]*|<>|<=|>=|[()[\],.=<>+\-*/]|[^\s]/g) ?? [];
}

function unescapedReservedWords(expression: string, kind: ExpressionKind): string[] {
  const tokens = tokenize(expression);
  const found: string[] = [];
  let pathExpected = kind !== "UpdateExpression";

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const upper = token.toUpperCase();
    const next = tokens[i + 1];

    if (token.startsWith("#") || token.startsWith(":")) {
      pathExpected = false;
      continue;
    }

    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(token)) {
      if (next === "(" && DYNAMODB_FUNCTIONS.has(token.toLowerCase())) {
        pathExpected = false;
        continue;
      }
      if (kind === "UpdateExpression" && UPDATE_CLAUSES.has(upper) && !pathExpected) {
        pathExpected = true;
        continue;
      }
      if (CONDITION_KEYWORDS.has(upper) && !pathExpected) {
        pathExpected = upper !== "BETWEEN";
        continue;
      }
      if (pathExpected && DYNAMODB_RESERVED_WORDS.has(upper)) found.push(token);
      pathExpected = false;
      continue;
    }

    if (token === "(" || token === "," || token === "." || token === "[") {
      pathExpected = true;
      continue;
    }

    pathExpected = false;
  }

  return found;
}

function collectExpressions(value: unknown, source: string, into: CapturedExpression[]): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const entry of value) collectExpressions(entry, source, into);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const field of EXPRESSION_FIELDS) {
    const expression = record[field];
    if (typeof expression === "string" && expression.length > 0) {
      into.push({ kind: field, expression, source });
    }
  }
  for (const nested of Object.values(record)) collectExpressions(nested, source, into);
}

function itemKey(item: Record<string, unknown>): string {
  if (typeof item.pk === "string") return `${item.pk}\0${String(item.sk ?? "")}`;
  return String(item.id ?? "");
}

function keyOf(key: Record<string, unknown>): string {
  if (typeof key.pk === "string") return `${key.pk}\0${String(key.sk ?? "")}`;
  return String(key.id ?? "");
}

class FakeDynamo {
  readonly commands: Array<{ name: string; input: Record<string, unknown> }> = [];
  private tables = new Map<string, Map<string, Record<string, unknown>>>();

  asClient(): DynamoDBClient {
    return { send: (command: { constructor: { name: string }; input: Record<string, unknown> }) => this.send(command) } as unknown as DynamoDBClient;
  }

  asDoc(): DynamoDBDocumentClient {
    return { send: (command: { constructor: { name: string }; input: Record<string, unknown> }) => this.send(command) } as unknown as DynamoDBDocumentClient;
  }

  private table(name: string): Map<string, Record<string, unknown>> {
    let table = this.tables.get(name);
    if (!table) {
      table = new Map();
      this.tables.set(name, table);
    }
    return table;
  }

  private async send(command: { constructor: { name: string }; input: Record<string, unknown> }): Promise<Record<string, unknown>> {
    const name = command.constructor.name;
    const input = command.input;
    this.commands.push({ name, input });

    if (name === "DescribeTableCommand") {
      return { Table: { TableName: input.TableName, TableStatus: "ACTIVE" } };
    }
    if (name === "DescribeTimeToLiveCommand") {
      return { TimeToLiveDescription: { TimeToLiveStatus: "ENABLED" } };
    }
    if (name === "CreateTableCommand" || name === "UpdateTimeToLiveCommand") {
      return {};
    }
    if (name === "GetCommand") {
      const table = this.table(String(input.TableName));
      const item = table.get(keyOf(input.Key as Record<string, unknown>));
      return item ? { Item: { ...item } } : {};
    }
    if (name === "PutCommand") {
      const item = { ...(input.Item as Record<string, unknown>) };
      this.table(String(input.TableName)).set(itemKey(item), item);
      return {};
    }
    if (name === "DeleteCommand") {
      this.table(String(input.TableName)).delete(keyOf(input.Key as Record<string, unknown>));
      return {};
    }
    if (name === "QueryCommand") {
      const pk = (input.ExpressionAttributeValues as Record<string, unknown> | undefined)?.[":pk"];
      const items = [...this.table(String(input.TableName)).values()].filter((item) => item.pk === pk);
      return { Items: items.map((item) => ({ ...item })) };
    }
    if (name === "ScanCommand") {
      const items = [...this.table(String(input.TableName)).values()];
      return { Items: items.map((item) => ({ ...item })) };
    }
    if (name === "BatchGetCommand") {
      const requestItems = input.RequestItems as Record<string, { Keys: Array<Record<string, unknown>> }>;
      const responses: Record<string, Array<Record<string, unknown>>> = {};
      for (const [tableName, request] of Object.entries(requestItems)) {
        const table = this.table(tableName);
        responses[tableName] = request.Keys
          .map((key) => table.get(keyOf(key)))
          .filter((item): item is Record<string, unknown> => Boolean(item))
          .map((item) => ({ ...item }));
      }
      return { Responses: responses };
    }
    if (name === "UpdateCommand") {
      return this.applyUpdate(input);
    }
    if (name === "TransactWriteCommand") {
      for (const entry of (input.TransactItems as Array<Record<string, Record<string, unknown>>>) ?? []) {
        if (entry.Put) {
          const item = { ...(entry.Put.Item as Record<string, unknown>) };
          this.table(String(entry.Put.TableName)).set(itemKey(item), item);
        } else if (entry.Delete) {
          this.table(String(entry.Delete.TableName)).delete(keyOf(entry.Delete.Key as Record<string, unknown>));
        } else if (entry.Update) {
          this.applyUpdate(entry.Update);
        }
      }
      return {};
    }
    throw new Error(`Unexpected DynamoDB command ${name}`);
  }

  private applyUpdate(input: Record<string, unknown>): Record<string, unknown> {
    const table = this.table(String(input.TableName));
    const key = input.Key as Record<string, unknown>;
    const id = keyOf(key);
    const item = { ...(table.get(id) ?? key) };
    const names = (input.ExpressionAttributeNames as Record<string, string> | undefined) ?? {};
    const values = (input.ExpressionAttributeValues as Record<string, unknown> | undefined) ?? {};
    const expression = String(input.UpdateExpression ?? "");

    const resolve = (token: string) => (token.startsWith("#") ? names[token] ?? token.slice(1) : token);

    const setMatch = expression.match(/SET\s+(.+?)(?:\s+(?:ADD|REMOVE|DELETE)\b|$)/i);
    if (setMatch) {
      for (const assignment of setMatch[1].split(",")) {
        const [rawName, rawValue] = assignment.split("=").map((part) => part.trim());
        if (!rawName || !rawValue) continue;
        item[resolve(rawName)] = values[rawValue];
      }
    }

    const addMatch = expression.match(/ADD\s+(.+?)(?:\s+(?:SET|REMOVE|DELETE)\b|$)/i);
    if (addMatch) {
      const parts = addMatch[1].trim().split(/\s+/);
      const attribute = resolve(parts[0] ?? "");
      const delta = Number(values[parts[1] ?? ""] ?? 0);
      item[attribute] = Number(item[attribute] ?? 0) + delta;
    }

    table.set(id, item);
    return { Attributes: { ...item } };
  }
}

function sampleRecord(id: string): EntityRecord {
  const now = new Date().toISOString();
  return {
    id,
    type: "people",
    content: "Ada Lovelace",
    contentKind: "text",
    searchText: "ada lovelace",
    createdAt: now,
    updatedAt: now,
    fedAt: now,
    createdBy: "tester",
    updatedBy: "tester",
  };
}

async function exerciseDynamoStore(fake: FakeDynamo): Promise<void> {
  const registry = new DynamoRegistry(fake.asDoc(), "entities-registry");
  const records = new DynamoRecords(fake.asClient(), fake.asDoc(), "entities");
  const storageId = "abc12345";

  await ensureRegistryTable(fake.asClient(), "entities-registry", "entities");
  await registry.createType({ name: "people", storageId, description: "A person", aliases: ["person"] });
  await registry.listTypes();
  await registry.getType("people");
  await registry.resolveType("person");
  await registry.addAlias("people", "human");
  await registry.putIds([{ id: "ada", storageId, typeName: "people" }]);
  await registry.lookupId("ada");
  await registry.adjustCount(storageId, 2);
  await registry.getCount(storageId);
  await registry.adjustCount(storageId, -1);
  await registry.putKey({
    name: "tester",
    hash: "abc",
    createdAt: new Date().toISOString(),
    revokedAt: null,
  });
  await registry.listKeys();
  await registry.findKeyByHash("abc");
  await registry.hasActiveKeys();
  await registry.setKeyNoRateLimit("tester", true);
  await registry.setKeyNoRateLimit("tester", false);
  await registry.revokeKey("tester");
  await registry.consumeOrganizerBudget("2026-12-27", 10);
  await registry.consumeRateLimit("tester", "window", 10);
  await records.ensureUnit(storageId);
  await records.putMany(storageId, [sampleRecord("ada")]);
  await records.putMany(storageId, [sampleRecord("ada"), sampleRecord("alan")]);
  await records.get(storageId, "ada");
  await records.listAll(storageId);
  await records.delete(storageId, "ada");
  await registry.deleteId("ada");
  await registry.renameType("people", "humans");
  await registry.reassignIds("people", "humans", storageId);
  await registry.deleteType("humans");
  await records.dropUnit(storageId);
  await registry.close();
  await records.close();
}

function sourceExpressions(): CapturedExpression[] {
  const found: CapturedExpression[] = [];
  const pattern = /\b(UpdateExpression|ConditionExpression|KeyConditionExpression|FilterExpression|ProjectionExpression)\s*:\s*(["'`])([\s\S]*?)\2/g;
  for (const file of ["../src/store/dynamodb.ts", "../src/store/organizer-dynamodb.ts"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    for (const match of source.matchAll(pattern)) {
      found.push({
        kind: match[1] as ExpressionKind,
        expression: match[3],
        source: file.replace("../", ""),
      });
    }
  }
  return found;
}

describe("DynamoDB reserved words", () => {
  it("treats shard as a reserved word that must be escaped", () => {
    assert.equal(DYNAMODB_RESERVED_WORDS.has("SHARD"), true);
    assert.deepEqual(
      unescapedReservedWords("SET kind = :kind, storageId = :storageId, shard = :shard ADD #count :delta", "UpdateExpression"),
      ["shard"],
    );
    assert.deepEqual(
      unescapedReservedWords("SET kind = :kind, storageId = :storageId, #shard = :shard ADD #count :delta", "UpdateExpression"),
      [],
    );
  });

  it("escapes every reserved word in expressions built by the DynamoDB store", async () => {
    const fake = new FakeDynamo();
    await exerciseDynamoStore(fake);

    const captured: CapturedExpression[] = [];
    for (const command of fake.commands) collectExpressions(command.input, command.name, captured);
    captured.push(...sourceExpressions());

    assert.ok(captured.length > 0, "the DynamoDB store built no expressions");
    assert.equal(
      captured.some((entry) => entry.expression.includes("#shard") || /\bshard\b/.test(entry.expression)),
      true,
      "count updates should mention the shard attribute",
    );

    const violations = captured.flatMap((entry) => {
      const words = unescapedReservedWords(entry.expression, entry.kind);
      return words.map((word) => `${entry.source} ${entry.kind} ${JSON.stringify(entry.expression)} uses unescaped reserved word ${word}`);
    });
    assert.deepEqual(violations, []);
  });
});

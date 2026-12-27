import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { converseText } from "../src/organizer/bedrock-text.ts";
import {
  regionFromOpenSearchEndpoint,
  resolveOpenSearchRegion,
} from "../src/store/opensearch-endpoint.ts";

describe("AWS compatibility", () => {
  it("derives the signing region from NextGen and classic OpenSearch hostnames", () => {
    assert.equal(
      regionFromOpenSearchEndpoint("https://abc123.aoss.us-east-1.on.aws"),
      "us-east-1",
    );
    assert.equal(
      regionFromOpenSearchEndpoint("https://abc123.us-west-2.aoss.amazonaws.com"),
      "us-west-2",
    );
    assert.equal(regionFromOpenSearchEndpoint("https://search.example.com"), undefined);
  });

  it("prefers the configured region and otherwise uses the endpoint hostname", () => {
    assert.equal(
      resolveOpenSearchRegion("eu-west-1", "https://abc123.aoss.us-east-1.on.aws"),
      "eu-west-1",
    );
    assert.equal(
      resolveOpenSearchRegion(undefined, "https://abc123.aoss.af-south-1.on.aws"),
      "af-south-1",
    );
    assert.equal(
      resolveOpenSearchRegion("", "https://abc123.eu-central-1.aoss.amazonaws.com"),
      "eu-central-1",
    );
  });

  it("accepts a custom configured OpenSearch endpoint without a hostname pattern check", () => {
    assert.equal(
      resolveOpenSearchRegion("us-east-1", "https://search.example.com/custom"),
      "us-east-1",
    );
  });

  it("collects only Bedrock text blocks and ignores reasoning blocks", () => {
    const text = converseText([
      { reasoningContent: { reasoningText: { text: "I should think first." } } },
      { text: "{\"summary\":\"Ada\"}" },
      { text: "" },
    ]);
    assert.equal(text, "{\"summary\":\"Ada\"}");
  });
});

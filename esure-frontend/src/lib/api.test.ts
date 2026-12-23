import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, RateLimitError, compareReports, createAuthorableScenario, createScenarioBundle, getRun, getScenario, getScenarioJsonFilename, listScenarios, parseReportJson, parseRetryAfter, startRun, MAX_BULK_EXPORT_SCENARIOS, type RunReport, type ScenarioDetail, type ScenarioSummary } from "./api";

const scenario: ScenarioSummary = {
  id: "xlm-payment",
  version: 1,
  name: "XLM payment",
  description: "Transfer XLM on Testnet.",
  contentHash: "sha256:scenario",
};

const run: RunReport = {
  id: "run-123",
  scenarioId: scenario.id,
  scenarioVersion: 1,
  scenarioSchemaVersion: 1,
  scenarioContentHash: scenario.contentHash,
  network: "testnet",
  status: "failed",
  createdAt: "2026-10-16T00:00:00.000Z",
  completedAt: "2026-10-16T00:00:10.000Z",
  steps: [{
    id: "pay",
    type: "payment",
    status: "failed",
    message: "Payment failed.",
    transactionHash: "f".repeat(64),
    stellarOperationCodes: ["op_no_trust"],
  }],
  assertions: [{
    type: "balanceEquals",
    status: "failed",
    expected: "100.0000000",
    actual: "0.0000000",
    message: "Balance mismatch.",
  }],
  summary: { stepsPassed: 0, stepsFailed: 1, assertionsPassed: 0, assertionsFailed: 1 },
  error: {
    code: "STELLAR_TRANSACTION_FAILED",
    message: "Payment failed.",
    category: "stellar",
    retryable: false,
    failedStepId: "pay",
  },
};

function mockResponse(body: string, status = 200) {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, {
    status,
    headers: { "content-type": "application/json" },
  })));
}

async function expectInvalidResponse(promise: Promise<unknown>) {
  const error = await promise.catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(ApiError);
  if (!(error instanceof ApiError)) throw new Error("Expected ApiError");
  expect(error).toMatchObject({
    message: "The server returned an invalid response. Please try again.",
    code: "INVALID_RESPONSE",
    status: 200,
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("frontend API response validation", () => {
  it("turns malformed JSON from a successful response into a recoverable API error", async () => {
    mockResponse("<html>upstream failure details</html>");

    await expectInvalidResponse(listScenarios());
    await expectInvalidResponse(getRun("run-123"));
  });

  it("rejects empty objects and missing catalogue items", async () => {
    mockResponse("{}");
    await expectInvalidResponse(listScenarios());
    await expectInvalidResponse(getRun("run-123"));

    mockResponse('{"scenarios":[]}');
    await expectInvalidResponse(listScenarios());
  });

  it("rejects catalogue rows with invalid field types", async () => {
    mockResponse(JSON.stringify({ items: [{ ...scenario, version: "1" }] }));

    await expectInvalidResponse(listScenarios());
  });

  it("rejects malformed scenario details for export", async () => {
    mockResponse(JSON.stringify({
      id: scenario.id,
      version: 1,
      name: scenario.name,
      description: scenario.description,
      contentHash: scenario.contentHash,
      network: "testnet",
      schemaVersion: 1,
      accounts: [],
      assets: [],
      steps: [null],
      assertions: [],
    }));

    await expectInvalidResponse(getScenario(scenario.id));

    mockResponse(JSON.stringify({
      id: scenario.id,
      version: 1,
      name: scenario.name,
      description: scenario.description,
      contentHash: scenario.contentHash,
      network: "mainnet",
      schemaVersion: 1,
      accounts: [],
      assets: [],
      steps: [],
      assertions: [],
    }));
    await expectInvalidResponse(getScenario(scenario.id));
  });

  it("rejects unknown run statuses and malformed report arrays", async () => {
    mockResponse(JSON.stringify({ ...run, status: "complete" }));
    await expectInvalidResponse(getRun("run-123"));

    mockResponse(JSON.stringify({ ...run, steps: {} }));
    await expectInvalidResponse(getRun("run-123"));

    mockResponse(JSON.stringify({
      ...run,
      assertions: [{ ...run.assertions[0], status: "skipped" }],
    }));
    await expectInvalidResponse(getRun("run-123"));

    mockResponse(JSON.stringify({ ...run, summary: { ...run.summary, stepsFailed: "1" } }));
    await expectInvalidResponse(getRun("run-123"));
  });

  it("preserves valid decimal strings, optional fields, and run data", async () => {
    mockResponse(JSON.stringify({ items: [scenario] }));
    await expect(listScenarios()).resolves.toEqual([scenario]);

    mockResponse(JSON.stringify(run));
    const result = await getRun("run-123");
    expect(result.assertions[0].expected).toBe("100.0000000");
    expect(result.assertions[0].actual).toBe("0.0000000");
    expect(result.steps[0].transactionHash).toBe("f".repeat(64));
    expect(result.steps[0].stellarOperationCodes).toEqual(["op_no_trust"]);
    expect(result.error?.failedStepId).toBe("pay");

    mockResponse(JSON.stringify(run));
    await expect(startRun("xlm-payment", 1)).resolves.toEqual(run);
  });

  it("sends the exact old or current scenario version and never omits it", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(run), { status: 200, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...run, scenarioVersion: 2 }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(startRun("xlm-payment", 1, "old-key")).resolves.toEqual(run);
    await expect(startRun("xlm-payment", 2, "current-key")).resolves.toEqual({ ...run, scenarioVersion: 2 });

    const oldPayload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    const currentPayload = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(oldPayload).toEqual({ scenarioId: "xlm-payment", scenarioVersion: 1, inputs: {} });
    expect(currentPayload).toEqual({ scenarioId: "xlm-payment", scenarioVersion: 2, inputs: {} });
  });

  it("does not retry or replace a removed version with the latest version", async () => {
    mockResponse(JSON.stringify({
      error: {
        code: "SCENARIO_VERSION_NOT_FOUND",
        message: "Scenario xlm-payment version 1 is not available.",
      },
    }), 404);

    const error = await startRun("xlm-payment", 1).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "SCENARIO_VERSION_NOT_FOUND", status: 404 });
  });

  it("does not expose malformed upstream bodies for unsuccessful responses", async () => {
    mockResponse("<html>private upstream diagnostic</html>", 502);

    const error = await listScenarios().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      message: "The request failed.",
      code: "UNKNOWN_ERROR",
      status: 502,
    });
    if (!(error instanceof ApiError)) throw new Error("Expected ApiError");
    expect(error.message).not.toContain("private upstream diagnostic");
  });
});

describe("scenario bundle export", () => {
  const detail = (id: string, version: number, amount: string): ScenarioDetail => ({
    id,
    version,
    name: id,
    description: `${id} on Testnet.`,
    contentHash: `sha256:${id}`,
    network: "testnet",
    schemaVersion: 1,
    accounts: [],
    assets: [],
    steps: [{ id: "payment", type: "payment", amount }],
    assertions: [{ type: "balanceEquals", amount }],
  });

  it("uses stable ordering and preserves exact amount strings with version/hash provenance", () => {
    const amount = "9007199254740993.0000001";
    const bundle = createScenarioBundle([
      detail("z-scenario", 3, amount),
      detail("a-scenario", 2, amount),
    ]);

    expect(bundle).toMatchObject({
      format: "esure-scenario-bundle",
      formatVersion: 1,
      network: "testnet",
      scenarios: [
        { id: "a-scenario", version: 2, contentHash: "sha256:a-scenario" },
        { id: "z-scenario", version: 3, contentHash: "sha256:z-scenario" },
      ],
    });
    expect(JSON.stringify(bundle)).toContain(`"amount":"${amount}"`);
  });

  it("limits the bundle size", () => {
    const scenarios = Array.from({ length: MAX_BULK_EXPORT_SCENARIOS + 1 }, (_, index) =>
      detail(`scenario-${index}`, 1, "1.0000000"),
    );

    expect(() => createScenarioBundle(scenarios)).toThrow(/Select between 1 and 20 scenarios/);
  });
});

describe("authorable scenario export", () => {
  const detail: ScenarioDetail = {
    id: "xlm-payment",
    version: 4,
    name: "XLM payment",
    description: "Send XLM on Testnet.",
    contentHash: "sha256:provenance-only",
    network: "testnet",
    schemaVersion: 1,
    accounts: [{ id: "sender", generate: true, fund: true }],
    assets: [{ id: "xlm", type: "native" }],
    steps: [{ id: "pay", type: "payment", amount: "1.0000001" }],
    assertions: [{ type: "stepSucceeded", step: "pay" }],
  };

  it("creates canonical authorable JSON without contentHash and preserves the version and amount", () => {
    const definition = createAuthorableScenario(detail);

    expect(definition).toEqual({
      schemaVersion: 1,
      id: "xlm-payment",
      version: 4,
      name: "XLM payment",
      description: "Send XLM on Testnet.",
      network: "testnet",
      accounts: detail.accounts,
      assets: detail.assets,
      steps: detail.steps,
      assertions: detail.assertions,
    });
    expect(JSON.stringify(definition)).not.toContain("contentHash");
    expect(JSON.stringify(definition)).toContain('"amount":"1.0000001"');
  });

  it("uses a stable ID/version filename and rejects unsafe identifiers", () => {
    expect(getScenarioJsonFilename(detail.id, detail.version)).toBe("xlm-payment-v4.json");
    expect(() => getScenarioJsonFilename("../xlm-payment", 4)).toThrow(/valid scenario ID and version/);
  });
});

describe("offline report parsing (Issue #47)", () => {
  it("parses valid report JSON successfully", () => {
    const parsed = parseReportJson(JSON.stringify(run));
    expect(parsed.id).toBe("run-123");
    expect(parsed.scenarioId).toBe("xlm-payment");
    expect(parsed.steps).toHaveLength(1);
  });

  it("rejects files exceeding byte limit", () => {
    expect(() => parseReportJson(JSON.stringify(run), 10)).toThrow(/too large/i);
  });

  it("rejects invalid JSON", () => {
    expect(() => parseReportJson("not json content")).toThrow(/valid JSON document/i);
  });

  it("rejects invalid report schema", () => {
    expect(() => parseReportJson(JSON.stringify({ not: "a report" }))).toThrow(/missing required report fields/i);
  });
});

describe("report comparison (Issue #48)", () => {
  const baseRun: RunReport = { ...run };
  const nextRun: RunReport = {
    ...run,
    id: "run-456",
    status: "passed",
    completedAt: "2026-10-16T00:00:15.000Z", // 15s duration vs 10s
    steps: [
      {
        id: "pay",
        type: "payment",
        status: "passed",
        message: "Payment succeeded.",
      },
      {
        id: "check",
        type: "balance",
        status: "passed",
        message: "Balance checked.",
      },
    ],
    assertions: [
      {
        type: "balanceEquals",
        status: "passed",
        expected: "100.0000000",
        actual: "100.0000000",
        message: "Balance matches.",
      },
      {
        type: "balanceEquals",
        status: "passed",
        expected: "200.0000000",
        actual: "200.0000000",
        message: "Second balance matches.",
      },
    ],
    summary: { stepsPassed: 2, stepsFailed: 0, assertionsPassed: 2, assertionsFailed: 0 },
    error: undefined,
  };

  it("computes step and assertion differences with stable keys and duration diff", () => {
    const comp = compareReports(baseRun, nextRun);
    expect(comp.scenariosMatch).toBe(true);
    expect(comp.scenarioIdMatch).toBe(true);
    expect(comp.versionMatch).toBe(true);
    expect(comp.contentHashMatch).toBe(true);
    expect(comp.statusA).toBe("failed");
    expect(comp.statusB).toBe("passed");
    expect(comp.statusChanged).toBe(true);
    expect(comp.durationMsA).toBe(10000);
    expect(comp.durationMsB).toBe(15000);
    expect(comp.durationDiffMs).toBe(5000);

    // pay changed from failed to passed, check was added
    expect(comp.steps).toHaveLength(2);
    const payStep = comp.steps.find((s) => s.id === "pay");
    expect(payStep?.statusChange).toBe("changed");
    expect(payStep?.statusA).toBe("failed");
    expect(payStep?.statusB).toBe("passed");

    const checkStep = comp.steps.find((s) => s.id === "check");
    expect(checkStep?.statusChange).toBe("added");

    // Assertions: balanceEquals#0 changed from failed to passed; balanceEquals#1 was added
    expect(comp.assertions).toHaveLength(2);
    const firstAssert = comp.assertions.find((a) => a.key === "balanceEquals#0");
    expect(firstAssert?.statusChange).toBe("changed");
    const secondAssert = comp.assertions.find((a) => a.key === "balanceEquals#1");
    expect(secondAssert?.statusChange).toBe("added");
  });

  it("detects scenario mismatch when id, version, or hash differs", () => {
    const mismatched = { ...nextRun, scenarioId: "other-flow" };
    const comp = compareReports(baseRun, mismatched);
    expect(comp.scenariosMatch).toBe(false);
    expect(comp.scenarioIdMatch).toBe(false);
  });
});

describe("parseRetryAfter", () => {

  it("parses a numeric seconds value", () => {
    expect(parseRetryAfter("30")).toBe(30);
    expect(parseRetryAfter("0")).toBe(0);
  });

  it("caps at maxSeconds (default 60)", () => {
    expect(parseRetryAfter("120")).toBe(60);
    expect(parseRetryAfter("120", 90)).toBe(90);
  });

  it("parses an HTTP-date value and returns remaining seconds (capped)", () => {
    const future = new Date(Date.now() + 5000).toUTCString();
    const result = parseRetryAfter(future);
    expect(result).toBeGreaterThanOrEqual(4);
    expect(result).toBeLessThanOrEqual(6);
  });

  it("returns null for null, empty, or unparseable values", () => {
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter("")).toBeNull();
    expect(parseRetryAfter("invalid-date")).toBeNull();
  });

  it("clamps expired HTTP-date to 0", () => {
    const past = new Date(Date.now() - 5000).toUTCString();
    const result = parseRetryAfter(past);
    expect(result).toBe(0);
  });
});

describe("RateLimitError from 429 response", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("throws RateLimitError with parsed retry-after seconds", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ error: { code: "RATE_LIMITED", message: "Too many requests" } }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": "15" } }
    )));
    const error = await listScenarios().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitError);
    if (!(error instanceof RateLimitError)) throw new Error("Expected RateLimitError");
    expect(error.retryAfterSeconds).toBe(15);
    expect(error.status).toBe(429);
  });

  it("throws RateLimitError with null retryAfterSeconds when header is absent", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ error: { code: "RATE_LIMITED", message: "Rate limited" } }),
      { status: 429, headers: { "content-type": "application/json" } }
    )));
    const error = await listScenarios().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitError);
    if (!(error instanceof RateLimitError)) throw new Error("Expected RateLimitError");
    expect(error.retryAfterSeconds).toBeNull();
  });
});

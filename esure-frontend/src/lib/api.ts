export interface ScenarioSummary {
  id: string;
  version: number;
  name: string;
  description: string;
  contentHash: string;
}

export interface ScenarioPreviewEntry {
  id?: string;
  type: string;
  [key: string]: string | string[] | undefined;
}

export interface ScenarioPreview {
  id: string;
  version: number;
  steps: ScenarioPreviewEntry[];
  assertions: ScenarioPreviewEntry[];
}

export type RunStatus = "requested" | "validating" | "running" | "passed" | "failed";

export interface StepResult {
  id: string;
  type: string;
  status: "passed" | "failed";
  transactionHash?: string;
  ledger?: number;
  stellarTransactionCode?: string;
  stellarOperationCodes?: string[];
  message: string;
}

export interface AssertionResult {
  type: string;
  status: "passed" | "failed";
  expected: JsonValue;
  actual: JsonValue;
  message: string;
  subject?: {
    account?: string;
    asset?: string;
    step?: string;
  };
  account?: string;
  asset?: string;
  step?: string;
}

export interface RunReport {
  id: string;
  scenarioId: string;
  scenarioVersion: number;
  scenarioSchemaVersion: 1;
  scenarioContentHash: string;
  network: "testnet";
  status: RunStatus;
  createdAt: string;
  completedAt?: string;
  steps: StepResult[];
  assertions: AssertionResult[];
  summary: {
    stepsPassed: number;
    stepsFailed: number;
    assertionsPassed: number;
    assertionsFailed: number;
  };
  error?: {
    code: string;
    message: string;
    category: "stellar" | "network" | "timeout" | "capacity" | "validation" | "internal";
    retryable: boolean;
    failedStepId?: string;
    stellarTransactionCode?: string;
    stellarOperationCodes?: string[];
  };
}

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface AssertionComparison {
  statusChanged: boolean;
  expectedChanged: boolean;
  actualChanged: boolean;
  changed: boolean;
}

export function deterministicJsonString(value: JsonValue): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map(deterministicJsonString).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${deterministicJsonString(value[key]!)}`).join(",")}}`;
}

export function jsonValuesEqual(left: JsonValue, right: JsonValue): boolean {
  return deterministicJsonString(left) === deterministicJsonString(right);
}

export function compareAssertionEvidence(
  previous: AssertionResult | undefined,
  current: AssertionResult,
): AssertionComparison {
  if (!previous) {
    return { statusChanged: false, expectedChanged: false, actualChanged: false, changed: false };
  }
  const statusChanged = previous.status !== current.status;
  const expectedChanged = !jsonValuesEqual(previous.expected, current.expected);
  const actualChanged = !jsonValuesEqual(previous.actual, current.actual);
  return { statusChanged, expectedChanged, actualChanged, changed: statusChanged || expectedChanged || actualChanged };
}

const validatedSubjectRef = /^[a-z][a-z0-9-]{0,63}$/;

export function assertionSubjectKey(assertion: AssertionResult): string | undefined {
  const subject = assertion.subject;
  const refs = {
    account: assertion.account ?? subject?.account,
    asset: assertion.asset ?? subject?.asset,
    step: assertion.step ?? subject?.step,
  };
  const parts = (["account", "asset", "step"] as const)
    .filter((key) => {
      const value = refs[key];
      return typeof value === "string" && validatedSubjectRef.test(value);
    })
    .map((key) => `${key}=${refs[key]}`);
  return parts.length ? parts.join("|") : undefined;
}

export function findMatchingAssertion(
  previousAssertions: AssertionResult[] | undefined,
  currentAssertion: AssertionResult,
  currentIndex: number,
  currentAssertions?: AssertionResult[],
): AssertionResult | undefined {
  if (!previousAssertions) return undefined;

  const key = assertionSubjectKey(currentAssertion);
  if (key) {
    return previousAssertions.find((candidate) =>
      candidate.type === currentAssertion.type && assertionSubjectKey(candidate) === key
    );
  }

  const currentOccurrenceSource = currentAssertions ?? previousAssertions;
  const occurrence = currentOccurrenceSource
    .slice(0, currentIndex)
    .filter((candidate) => candidate.type === currentAssertion.type)
    .length;
  return previousAssertions
    .filter((candidate) => candidate.type === currentAssertion.type)[occurrence];
}

interface ApiErrorBody {
  error?: { code?: string; message?: string };
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function listScenarios(signal?: AbortSignal): Promise<ScenarioSummary[]> {
  const data = await request<{ items: ScenarioSummary[] }>("/api/backend/api/v1/scenarios", { signal });
  return data.items;
}

export function getScenario(scenarioId: string, signal?: AbortSignal): Promise<ScenarioPreview> {
  return request<ScenarioPreview>(`/api/backend/api/v1/scenarios/${encodeURIComponent(scenarioId)}`, { signal });
}

export function startRun(scenarioId: string): Promise<RunReport> {
  return request<RunReport>("/api/backend/api/v1/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scenarioId, inputs: {} }),
  });
}

export function getRun(runId: string, signal?: AbortSignal): Promise<RunReport> {
  return request<RunReport>(`/api/backend/api/v1/runs/${encodeURIComponent(runId)}`, { signal });
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, headers: { accept: "application/json", ...init?.headers } });
  const data = (await response.json().catch(() => ({}))) as T & ApiErrorBody;
  if (!response.ok) {
    throw new ApiError(data.error?.message ?? "The request failed.", data.error?.code ?? "UNKNOWN_ERROR", response.status);
  }
  return data;
}

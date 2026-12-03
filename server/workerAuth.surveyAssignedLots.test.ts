import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Execute the production router and shared builder. Only DB/integration
// boundaries are mocked; no copied handler, live data, or network calls.
const db = vi.hoisted(() => ({
  getWorkerBySurveyAppUserId: vi.fn(),
  createWorker: vi.fn(),
}));
vi.mock("./fieldWorkerDb", () => db);
vi.mock("./buildingIdLinkageDb", () => ({}));
vi.mock("./complianceDb", () => ({}));
vi.mock("./services/zoho", () => ({}));
vi.mock("./utils/pinHashing", () => ({ verifyPinBcrypt: vi.fn() }));
vi.mock("./utils/rateLimiter", () => ({ isLockedOut: vi.fn(), recordFailedAttempt: vi.fn(), clearAttempts: vi.fn() }));
vi.mock("./phonePinSessions", () => ({ PHONE_PIN_SESSION_HEADER: "x-test-session", resolvePhonePinSession: vi.fn(), issuePhonePinSession: vi.fn() }));

import { workerAuthRouter } from "./routers/workerAuth";

const worker = { id: 17, name: "Synthetic worker", email: "worker@example.invalid", role: "cherry_picker", status: "active", preferredWebhookType: "monthly" };
// Actual buildUserResponse shape from mottainai-platform-backend
// src/Routes/V1/users.js at 2eecaba67f47b98bf9f4eaa1d19dbb4046aa9fb2;
// ordinary operationalLots lose webhooks/IDs/numbers before reaching this router.
const sparseLot = { lotCode: "DIC-410", lotName: "Lot 410", companyName: "Synthetic company" };
const scopedLots = [410, 414].map(n => ({
  lotCode: `DIC-${n}`, lotName: `Scoped lot ${n}`, companyName: "Synthetic scope",
  paytWebhook: `https://payt.invalid/${n}`, monthlyWebhook: `https://monthly.invalid/${n}`,
  lotId: n + 1000, lotNumber: n,
  location: "not-for-cache", customers: [{ private: "not-for-cache" }],
}));
const scopedExpected = scopedLots.map(({ location, customers, ...lot }) => lot);
const emptyMetadata = { paytWebhook: null, monthlyWebhook: null, lotId: null, lotNumber: null };
const caller = workerAuthRouter.createCaller({ user: null, req: { headers: {} }, res: {} } as any);

function response(data: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => data, text: async () => "Synthetic rejection" };
}
function surveyUser(overrides: Record<string, unknown> = {}) {
  return { id: "synthetic-survey-user", email: "worker@example.invalid", fullName: "Synthetic worker", role: "cherry_picker", companyId: null, assignedLots: scopedLots, ...overrides };
}
function mockFetch(user: unknown, wrapped = true, adminLots: unknown[] = []) {
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.origin === "https://survey.invalid" && url.pathname === "/users/login") {
      expect(init?.method).toBe("POST");
      expect(JSON.parse(init?.body as string)).toEqual({ email: "worker@example.invalid", password: "synthetic-base64" });
      return response({ token: "synthetic-survey-token", user });
    }
    if (url.origin === "https://survey.invalid" && url.pathname === "/users/me") {
      expect(init?.headers).toEqual({ Authorization: "Bearer synthetic-survey-token" });
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return response(wrapped ? { user } : user);
    }
    if (url.origin === "https://admin.invalid" && url.pathname === "/api/trpc/lots.list") {
      return response([{ result: { data: { json: { lots: adminLots } } } }]);
    }
    throw new Error(`Unexpected mocked endpoint: ${url.origin}${url.pathname}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
async function invoke(path: "login" | "refresh", extra: Record<string, unknown> = {}) {
  if (path === "login") return caller.supervisorLogin({ email: "Worker@example.invalid", password: "synthetic-base64", ...extra } as any);
  return caller.getAssignedLots({ surveyToken: "synthetic-survey-token", ...extra } as any);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("SURVEY_API_URL", "https://survey.invalid");
  vi.stubEnv("ADMIN_DASHBOARD_URL", "https://admin.invalid");
  db.getWorkerBySurveyAppUserId.mockResolvedValue(worker);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

for (const path of ["login", "refresh"] as const) {
  describe(`production ${path} lot cache`, () => {
    it.each([null, undefined, ""])("preserves scoped prefixed 410/414 metadata for companyless=%s, no extra fetch or widening", async companyId => {
      const fetchMock = mockFetch(surveyUser({ companyId }));
      const result = await invoke(path);
      expect(result.assignedLots).toEqual(scopedExpected);
      expect(fetchMock).toHaveBeenCalledOnce(); // only verified Survey request
      if (path === "login") {
        expect(result).toEqual({
          success: true, surveyToken: "synthetic-survey-token", assignedLots: scopedExpected,
          worker: {
            id: 17, name: worker.name, email: worker.email, role: "cherry_picker", preferredWebhookType: "monthly",
            surveyAppUserId: "synthetic-survey-user", companyId: null, companyName: null, defaultLotCode: null,
            monthlyBilling: false, sessionType: "supervisor", surveyAppRole: "cherry_picker", loginMethod: "survey_app",
          },
        });
      } else expect(Object.keys(result)).toEqual(["assignedLots"]);
    });

    it.each(["user", "supervisor", "field_supervisor", "cherry_picker"])("keeps sparse production ordinary serializer and legacy endpoint for company-bound %s", async role => {
      const fetchMock = mockFetch(surveyUser({ role, companyId: "SYNTHETIC-COMPANY", assignedLots: [sparseLot] }), true, [
        { lotCode: "DIC-410", id: 91, lotNumber: 410, paytWebhook: "https://legacy.invalid/410", monthlyWebhook: null },
        { lotCode: "DIC-414", id: 92, paytWebhook: "https://unassigned.invalid/414" },
      ]);
      const result = await invoke(path);
      expect(result.assignedLots).toEqual([{ ...sparseLot, paytWebhook: "https://legacy.invalid/410", monthlyWebhook: null, lotId: 91, lotNumber: 410 }]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [url, init] = fetchMock.mock.calls[1];
      const parsed = new URL(url);
      expect(parsed.pathname).toBe("/api/trpc/lots.list");
      expect(parsed.searchParams.get("batch")).toBe("1");
      expect(JSON.parse(parsed.searchParams.get("input")!)).toEqual({ "0": { json: { companyId: "SYNTHETIC-COMPANY", page: 1, limit: 200 } } });
      expect(Object.keys(init!)).toEqual(["signal"]); // no new token/header
    });

    it.each(["user", "supervisor", "field_supervisor"])("companyless %s does not preserve upstream metadata or trust local/caller cherry_picker role", async role => {
      const fetchMock = mockFetch(surveyUser({ role }));
      const result = await invoke(path, { role: "cherry_picker", companyId: null });
      expect(result.assignedLots).toEqual(scopedLots.map(lot => ({ ...lot, ...emptyMetadata })));
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it("retains the ordinary sparse companyless return without a lookup or inferred number", async () => {
      const fetchMock = mockFetch(surveyUser({ role: "user", assignedLots: [sparseLot] }));
      expect((await invoke(path)).assignedLots).toEqual([{ ...sparseLot, ...emptyMetadata }]);
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it("does not return scoped fields after rejected Survey authentication", async () => {
      const fetchMock = vi.fn(async () => response({ user: surveyUser() }, false, 401));
      vi.stubGlobal("fetch", fetchMock);
      await expect(invoke(path)).rejects.toThrow(path === "login" ? "Synthetic rejection" : "Survey App /users/me returned 401");
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(db.getWorkerBySurveyAppUserId).not.toHaveBeenCalled();
    });

    it("retains null enrichment on legacy Admin failure, without another lookup", async () => {
      const fetchMock = mockFetch(surveyUser({ role: "user", companyId: "SYNTHETIC", assignedLots: [sparseLot] }));
      fetchMock.mockImplementationOnce(async () => path === "login"
        ? response({ token: "synthetic-survey-token", user: surveyUser({ role: "user", companyId: "SYNTHETIC", assignedLots: [sparseLot] }) })
        : response({ user: surveyUser({ role: "user", companyId: "SYNTHETIC", assignedLots: [sparseLot] }) }));
      fetchMock.mockImplementationOnce(async () => response({}, false, 503));
      expect((await invoke(path)).assignedLots).toEqual([{ ...sparseLot, ...emptyMetadata }]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });
}

describe("production role/verification negatives", () => {
  it.each(["admin", "superadmin", "CHERRY_PICKER", "cherry_picker ", undefined, null])("login retains role rejection for %s", async role => {
    const fetchMock = mockFetch(surveyUser({ role }));
    await expect(invoke("login", { role: "cherry_picker" })).rejects.toThrow("does not have supervisor access");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(db.getWorkerBySurveyAppUserId).not.toHaveBeenCalled();
  });

  it.each(["admin", "superadmin", "CHERRY_PICKER", "cherry_picker ", undefined, null])("refresh retains legacy behavior for verified companyless %s", async role => {
    const fetchMock = mockFetch(surveyUser({ role }));
    expect((await invoke("refresh", { role: "cherry_picker" })).assignedLots).toEqual(scopedLots.map(lot => ({ ...lot, ...emptyMetadata })));
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("refresh accepts the legacy direct /users/me user envelope", async () => {
    const fetchMock = mockFetch(surveyUser(), false);
    expect((await invoke("refresh")).assignedLots).toEqual(scopedExpected);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each(["inactive", "on_leave"])("login still rejects %s shadow worker before returning lots", async status => {
    db.getWorkerBySurveyAppUserId.mockResolvedValue({ ...worker, status });
    const fetchMock = mockFetch(surveyUser());
    await expect(invoke("login")).rejects.toThrow("Supervisor access is inactive");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(db.createWorker).not.toHaveBeenCalled();
  });
});

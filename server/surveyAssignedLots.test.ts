import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSurveyAssignedLots } from "./surveyAssignedLots";

// Production serializer: mottainai-platform-backend src/Routes/V1/users.js,
// buildUserResponse, source revision 2eecaba67f47b98bf9f4eaa1d19dbb4046aa9fb2.
// It emits only these three lot fields, not upstream webhook metadata.
// Do not test ordinary users with an enriched fixture; all values are synthetic.
const sparseLot = { lotCode: "DIC-410", lotName: "Lot 410", companyName: "Synthetic company" };
const scopedLots = [410, 414].map(n => ({
  lotCode: `DIC-${n}`,
  lotName: `Scoped lot ${n}`,
  companyName: "Synthetic scope",
  paytWebhook: `https://payt.invalid/${n}`,
  monthlyWebhook: `https://monthly.invalid/${n}`,
  lotId: n + 1000,
  lotNumber: n,
  location: "not-for-cache",
  customers: [{ private: "not-for-cache" }],
}));
const scopedExpected = scopedLots.map(({ location, customers, ...lot }) => lot);
const emptyMetadata = { paytWebhook: null, monthlyWebhook: null, lotId: null, lotNumber: null };

function adminResponse(lots: unknown[]) {
  return { ok: true, json: async () => [{ result: { data: { json: { lots } } } }] };
}

afterEach(() => vi.unstubAllGlobals());

describe("buildSurveyAssignedLots — limited companyless cherry_picker scope", () => {
  it.each([null, undefined, ""])("preserves supplied prefixed 410/414 fields with companyId=%s, no fetch or widening", async companyId => {
    const fetchImpl = vi.fn(() => { throw new Error("no lookup permitted"); });
    vi.stubGlobal("fetch", fetchImpl);
    const result = await buildSurveyAssignedLots({ role: "cherry_picker", companyId, assignedLots: scopedLots });
    expect(result).toEqual(scopedExpected);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.map(lot => lot.lotCode)).toEqual(["DIC-410", "DIC-414"]);
  });

  it("does not invent missing metadata or infer lotNumber from a prefixed code", async () => {
    const fetchImpl = vi.fn();
    expect(await buildSurveyAssignedLots({ role: "cherry_picker", assignedLots: [sparseLot] }, { fetchImpl }))
      .toEqual([{ ...sparseLot, ...emptyMetadata }]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("preserves explicit empty strings and zero values; removes unrelated fields and invalid scoped rows", async () => {
    const result = await buildSurveyAssignedLots({
      role: "cherry_picker",
      assignedLots: [null, { lotCode: "" }, { ...scopedLots[0], lotName: "", companyName: null, paytWebhook: "", monthlyWebhook: null, lotId: 0, lotNumber: 0 }] as any,
    });
    expect(result).toEqual([{ lotCode: "DIC-410", lotName: "", companyName: null, paytWebhook: "", monthlyWebhook: null, lotId: 0, lotNumber: 0 }]);
  });

  it.each(["user", "supervisor", "field_supervisor", "admin", "superadmin", "CHERRY_PICKER", "Cherry_Picker", "cherry_picker ", "franchisee", "field_manager", null, undefined])
    ("does not enable preservation for companyless role %s", async role => {
      const fetchImpl = vi.fn();
      const result = await buildSurveyAssignedLots({ role, companyId: null, assignedLots: scopedLots }, { fetchImpl });
      // Legacy spread shape is retained for ordinary users; upstream metadata is
      // overwritten by null enrichment rather than trusted without the role gate.
      expect(result).toEqual(scopedLots.map(lot => ({ ...lot, ...emptyMetadata })));
      expect(fetchImpl).not.toHaveBeenCalled();
    });

  it.each(["user", "supervisor", "field_supervisor", "cherry_picker", "admin", null, undefined])
    ("retains actual legacy lots.list lookup for company-bound role %s and sparse serializer", async role => {
      const fetchImpl = vi.fn(async () => adminResponse([
        { lotCode: "DIC-410", paytWebhook: "https://legacy-payt.invalid/410", monthlyWebhook: "https://legacy-monthly.invalid/410", id: 71, lotNumber: 410 },
        { lotCode: "DIC-414", id: 72 }, // unassigned; must never be appended
      ]));
      const result = await buildSurveyAssignedLots({ role, companyId: "SYNTHETIC-COMPANY", assignedLots: [sparseLot] }, { adminApi: "https://admin.invalid", fetchImpl });
      expect(fetchImpl).toHaveBeenCalledOnce();
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      const parsed = new URL(url);
      expect(parsed.origin).toBe("https://admin.invalid");
      expect(parsed.pathname).toBe("/api/trpc/lots.list");
      expect(parsed.searchParams.get("batch")).toBe("1");
      expect(JSON.parse(parsed.searchParams.get("input")!)).toEqual({ "0": { json: { companyId: "SYNTHETIC-COMPANY", page: 1, limit: 200 } } });
      expect(Object.keys(init)).toEqual(["signal"]);
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(result).toEqual([{ ...sparseLot, paytWebhook: "https://legacy-payt.invalid/410", monthlyWebhook: "https://legacy-monthly.invalid/410", lotId: 71, lotNumber: 410 }]);
    });

  it("company-bound cherry_picker uses Admin values, not supplied scoped metadata", async () => {
    const fetchImpl = vi.fn(async () => adminResponse([{ lotCode: "DIC-410", id: 71 }]));
    expect(await buildSurveyAssignedLots({ role: "cherry_picker", companyId: "SYNTHETIC", assignedLots: [scopedLots[0]] }, { fetchImpl }))
      .toEqual([{ ...scopedLots[0], ...emptyMetadata, lotId: 71 }]);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("ordinary sparse companyless response keeps absent names and null legacy metadata, without normalization", async () => {
    const raw = [{ lotCode: "DIC-410" }, { lotCode: "", lotName: null, companyName: "" }];
    expect(await buildSurveyAssignedLots({ role: "user", assignedLots: raw })).toEqual(raw.map(lot => ({ ...lot, ...emptyMetadata })));
  });

  it.each([
    { label: "HTTP failure", response: { ok: false, json: async () => { throw new Error("must not parse"); } } },
    { label: "tRPC error", response: { ok: true, json: async () => [{ error: { message: "synthetic" } }] } },
    { label: "no collection", response: { ok: true, json: async () => ({}) } },
    { label: "invalid collection", response: { ok: true, json: async () => [{ result: { data: { json: { lots: {} } } } }] } },
  ])("keeps ordinary fallback on $label", async ({ response }) => {
    const fetchImpl = vi.fn(async () => response);
    expect(await buildSurveyAssignedLots({ role: "user", companyId: "SYNTHETIC", assignedLots: [sparseLot] }, { fetchImpl }))
      .toEqual([{ ...sparseLot, ...emptyMetadata }]);
  });

  it("keeps ordinary fallback on network rejection and exact unmatched lotCode", async () => {
    for (const fetchImpl of [vi.fn(async () => { throw new Error("offline"); }), vi.fn(async () => adminResponse([{ lotCode: "410", id: 71, lotNumber: 410 }]))]) {
      expect(await buildSurveyAssignedLots({ role: "user", companyId: "SYNTHETIC", assignedLots: [sparseLot] }, { fetchImpl }))
        .toEqual([{ ...sparseLot, ...emptyMetadata }]);
    }
  });

  it.each([null, undefined, {}])("retains empty cache for non-array lots %s", async assignedLots => {
    expect(await buildSurveyAssignedLots({ role: "cherry_picker", assignedLots: assignedLots as any })).toEqual([]);
    expect(await buildSurveyAssignedLots({ role: "user", assignedLots: assignedLots as any })).toEqual([]);
  });
});

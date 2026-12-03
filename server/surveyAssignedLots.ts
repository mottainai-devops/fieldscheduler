type SurveyLot = {
  lotCode: string;
  lotName?: string | null;
  companyName?: string | null;
  paytWebhook?: string | null;
  monthlyWebhook?: string | null;
  lotId?: number | null;
  lotNumber?: number | null;
};

type SurveyUserLots = {
  role?: string | null;
  companyId?: string | null;
  assignedLots?: SurveyLot[] | null;
};

type AdminLot = {
  lotCode?: string | null;
  paytWebhook?: string | null;
  monthlyWebhook?: string | null;
  id?: number | null;
  lotNumber?: number | null;
};

type FetchLike = (input: string, init?: RequestInit) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

/**
 * Call only with the verified Survey /users/login or /users/me response, never
 * with a caller-supplied role or the local shadow worker's role.
 * Only companyless, exact-role cherry_picker responses preserve supplied lot
 * metadata. All other responses retain the legacy lots.list lookup and shape.
 */
export async function buildSurveyAssignedLots(
  surveyUser: SurveyUserLots,
  options: { adminApi?: string; fetchImpl?: FetchLike } = {},
) {
  const rawLots = Array.isArray(surveyUser.assignedLots) ? surveyUser.assignedLots : [];
  const surveyCompanyId = String(surveyUser.companyId || "");

  if (surveyUser.role === "cherry_picker" && !surveyCompanyId) {
    // Survey supplies the authorized scope; do not look up or append other lots.
    return rawLots
      .filter(lot => Boolean(lot?.lotCode))
      .map(lot => ({
        lotCode: lot.lotCode,
        lotName: lot.lotName,
        companyName: lot.companyName,
        paytWebhook: lot.paytWebhook ?? null,
        monthlyWebhook: lot.monthlyWebhook ?? null,
        lotId: lot.lotId ?? null,
        lotNumber: lot.lotNumber ?? null,
      }));
  }

  // Preserve the ordinary-user path from main: one company-bound lots.list
  // request, no new credential, exact lotCode matching and unchanged fallback.
  const adminApi = options.adminApi || process.env.ADMIN_DASHBOARD_URL || "https://admin.kowope.xyz";
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const adminLotMap = new Map<string, AdminLot>();
  if (surveyCompanyId) {
    try {
      const response = await fetchImpl(
        `${adminApi}/api/trpc/lots.list?batch=1&input=${encodeURIComponent(JSON.stringify({ "0": { json: { companyId: surveyCompanyId, page: 1, limit: 200 } } }))}`,
        { signal: AbortSignal.timeout(8000) },
      );
      if (response.ok) {
        const data = await response.json() as { 0?: { result?: { data?: { json?: { lots?: AdminLot[] } } } } };
        const adminLots = data?.[0]?.result?.data?.json?.lots ?? [];
        for (const lot of adminLots) {
          if (lot.lotCode) adminLotMap.set(lot.lotCode, lot);
        }
      }
    } catch {
      // Legacy behavior: Admin unavailable yields null enrichment, not new scope.
    }
  }

  return rawLots.map(lot => {
    const match = adminLotMap.get(lot.lotCode);
    return {
      ...lot,
      paytWebhook: match?.paytWebhook ?? null,
      monthlyWebhook: match?.monthlyWebhook ?? null,
      lotId: match?.id ?? null,
      lotNumber: match?.lotNumber ?? null,
    };
  });
}

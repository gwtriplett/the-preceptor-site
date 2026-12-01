// Current preceptor fee per clinical hour, from the Settings row. New
// rotations copy it at creation so a later price change (e.g. 10 -> 12.50)
// never alters what existing rotations were charged.
const BASE_ID = "appf6D9Nbhb5Wg43L";
const SETTINGS_TABLE_ID = "tblWrhu0Macqnjt3H";
export const PRECEPTOR_FEE_FIELD = "Preceptor Fee (per hour)";

export async function currentPreceptorFee(token: string): Promise<number | null> {
  try {
    const resp = await fetch(
      `https://api.airtable.com/v0/${BASE_ID}/${SETTINGS_TABLE_ID}?maxRecords=1&fields[]=${encodeURIComponent(PRECEPTOR_FEE_FIELD)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!resp.ok) return null;
    const data: any = await resp.json();
    const fee = data?.records?.[0]?.fields?.[PRECEPTOR_FEE_FIELD];
    return typeof fee === "number" && fee > 0 ? fee : null;
  } catch {
    return null;
  }
}

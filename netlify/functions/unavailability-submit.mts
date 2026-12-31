import type { Context, Config } from "@netlify/functions";

const STUDENTS_BASE_ID = "appf6D9Nbhb5Wg43L";
const STUDENTS_TABLE_ID = "tblesg1u5m2ec3cgg";
const ROTATIONS_TABLE_ID = "tbl6l75OeBLNzSp0i";
const UNAVAILABILITY_TABLE_ID = "tblrbit6Z4MIyds8F";

function isValidDate(d: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(new Date(d + "T00:00:00").getTime());
}

// A student can have multiple Students records (one per semester/quarter). When
// several match the same email, prefer whichever enrollment is actually current.
// Pipeline Status lives on Rotations — each candidate is ranked by the best
// status among its linked rotations.
function statusRank(pipelineStatus: string): number {
  const s = pipelineStatus || "";
  if (s.includes("Active Rotation")) return 0;
  if (s.includes("Enrollment Completed") || s.includes("Payment Plan")) return 1;
  return 2;
}

export default async (req: Request, context: Context) => {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Use POST" }), { status: 405 });
  }

  let input: any;
  try {
    input = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), { status: 400 });
  }

  const studentEmail = (input.studentEmail || "").toString().trim();
  const startDate = (input.startDate || "").toString().trim();
  const endDate = (input.endDate || startDate || "").toString().trim();
  const reason = (input.reason || "").toString().trim();

  if (!studentEmail) {
    return new Response(JSON.stringify({ error: "Missing student email." }), { status: 400 });
  }
  if (!isValidDate(startDate) || !isValidDate(endDate)) {
    return new Response(JSON.stringify({ error: "Please provide a valid start date." }), { status: 400 });
  }

  const token = Netlify.env.get("AIRTABLE_TOKEN");
  if (!token) {
    return new Response(JSON.stringify({ error: "Server is missing AIRTABLE_TOKEN. Set it in Netlify Site settings > Environment variables." }), { status: 500 });
  }

  try {
    const lookupUrl = `https://api.airtable.com/v0/${STUDENTS_BASE_ID}/${STUDENTS_TABLE_ID}?filterByFormula=${encodeURIComponent(`LOWER({Email})="${studentEmail.toLowerCase()}"`)}`;
    const lookupResp = await fetch(lookupUrl, { headers: { Authorization: `Bearer ${token}` } });
    const lookupData = await lookupResp.json();
    if (!lookupResp.ok) {
      return new Response(JSON.stringify({ error: lookupData?.error?.message || "Could not look up student record." }), { status: lookupResp.status });
    }
    const candidates = (lookupData?.records || []) as any[];
    const rotationIds = candidates.flatMap(c => (c.fields?.["Rotations"] || []) as string[]);
    const rotationStatus: Record<string, string> = {};
    if (candidates.length > 1 && rotationIds.length) {
      const formula = `OR(${rotationIds.map(id => `RECORD_ID()="${id}"`).join(",")})`;
      const rotUrl = `https://api.airtable.com/v0/${STUDENTS_BASE_ID}/${ROTATIONS_TABLE_ID}?filterByFormula=${encodeURIComponent(formula)}&fields[]=${encodeURIComponent("Pipeline Status")}`;
      const rotResp = await fetch(rotUrl, { headers: { Authorization: `Bearer ${token}` } });
      const rotData = await rotResp.json();
      if (rotResp.ok) (rotData?.records || []).forEach((r: any) => { rotationStatus[r.id] = r.fields?.["Pipeline Status"] || ""; });
    }
    const candidateRank = (c: any) =>
      Math.min(2, ...((c.fields?.["Rotations"] || []) as string[]).map(id => statusRank(rotationStatus[id] || "")));
    candidates.sort((a, b) => {
      const byStatus = candidateRank(a) - candidateRank(b);
      if (byStatus !== 0) return byStatus;
      return (b.createdTime || "").localeCompare(a.createdTime || "");
    });
    const studentRecordId = candidates[0]?.id;
    if (!studentRecordId) {
      return new Response(JSON.stringify({ error: "Could not find a student record for that email." }), { status: 404 });
    }

    // Link the rotation these dates fall in (or the student's latest open one).
    let rotationId = "";
    const ownRotations = (candidates[0]?.fields?.["Rotations"] || []) as string[];
    if (ownRotations.length) {
      try {
        const formula = `OR(${ownRotations.map(id => `RECORD_ID()="${id}"`).join(",")})`;
        const f = ["Requested Start Date", "Requested End Date", "Pipeline Status"].map(x => `&fields[]=${encodeURIComponent(x)}`).join("");
        const rResp = await fetch(`https://api.airtable.com/v0/${STUDENTS_BASE_ID}/${ROTATIONS_TABLE_ID}?filterByFormula=${encodeURIComponent(formula)}${f}`, { headers: { Authorization: `Bearer ${token}` } });
        const rData: any = await rResp.json();
        const rots = ((rResp.ok && rData?.records) || []) as any[];
        const ended = (r: any) => /✅ Completed|Withdrawn|Terminated/.test(r.fields?.["Pipeline Status"] || "");
        const covers = rots.find(r => (r.fields?.["Requested Start Date"] || "") <= startDate && startDate <= (r.fields?.["Requested End Date"] || ""));
        const open = rots.filter(r => !ended(r)).sort((x, y) => (y.fields?.["Requested Start Date"] || "").localeCompare(x.fields?.["Requested Start Date"] || ""))[0];
        rotationId = (covers || open)?.id || "";
      } catch { /* still save without a rotation */ }
    }

    const fields: Record<string, any> = {
      "Students": [studentRecordId],
      ...(rotationId ? { "Rotation": [rotationId] } : {}),
      "Status": "New",
      "Unavailable Start Date": startDate,
      "Unavailable End Date": endDate,
    };
    if (reason) fields["Reason"] = reason;

    const createResp = await fetch(`https://api.airtable.com/v0/${STUDENTS_BASE_ID}/${UNAVAILABILITY_TABLE_ID}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ records: [{ fields }], typecast: true }),
    });
    const createData = await createResp.json();
    if (!createResp.ok) {
      return new Response(JSON.stringify({ error: createData?.error?.message || "Airtable rejected the submission." }), { status: createResp.status });
    }

    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err?.message || "Proxy error" }), { status: 502 });
  }
};

export const config: Config = {
  path: "/.netlify/functions/unavailability-submit",
};

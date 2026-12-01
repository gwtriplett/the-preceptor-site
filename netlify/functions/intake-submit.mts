import type { Context, Config } from "@netlify/functions";
import { currentPreceptorFee, PRECEPTOR_FEE_FIELD } from "./lib/preceptor-fee.mts";

const STUDENTS_BASE_ID = "appf6D9Nbhb5Wg43L";
const STUDENTS_TABLE_ID = "tblesg1u5m2ec3cgg";
const ROTATIONS_TABLE_ID = "tbl6l75OeBLNzSp0i";

function phoneDigits(phone: any): string {
  return (phone || "").toString().replace(/\D/g, "").slice(-10);
}

function splitEmails(v: any): string[] {
  return (v || "").toString().split(/[;,]/).map((x: string) => x.trim().toLowerCase()).filter((x: string) => x.includes("@"));
}

// YY-last4 of phone, bumped to the next free number if another person
// already has it — a Student ID must point to exactly one student.
function uniqueStudentId(yy: string, phone: string, everyone: any[], selfId: string | null): string {
  const taken = new Set(everyone.filter((r) => r.id !== selfId).map((r) => (r.fields?.["Student ID"] || "").toString()));
  let n = Number(phoneDigits(phone).slice(-4) || "0");
  for (let i = 0; i < 10000; i++) {
    const id = `${yy}-${String((n + i) % 10000).padStart(4, "0")}`;
    if (!taken.has(id)) return id;
  }
  return `${yy}-${String(n).padStart(4, "0")}`;
}

async function airtableFetch(token: string, path: string, init: RequestInit = {}) {
  const resp = await fetch(`https://api.airtable.com/v0/${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
  const data = await resp.json();
  return { resp, data };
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

  const firstName = (input.firstName || "").toString().trim();
  const lastName = (input.lastName || "").toString().trim();
  const email = (input.email || "").toString().trim();
  const phone = (input.phone || "").toString().trim();
  const semesterQuarter = (input.semesterQuarter || "").toString().trim();
  const courseName = (input.courseName || "").toString().trim();

  if (!firstName || !lastName || !email || !phone) {
    return new Response(JSON.stringify({ error: "First name, last name, email, and phone are required." }), { status: 400 });
  }
  if (!semesterQuarter) {
    return new Response(JSON.stringify({ error: "Semester / Quarter is required." }), { status: 400 });
  }
  if (!courseName) {
    return new Response(JSON.stringify({ error: "Course name is required." }), { status: 400 });
  }

  const startDate = (input.startDate || "").toString();
  const yy = startDate
    ? String(new Date(startDate + "T00:00:00").getFullYear()).slice(-2)
    : String(new Date().getFullYear()).slice(-2);
  const studentName = `${lastName}, ${firstName}`;

  const token = Netlify.env.get("AIRTABLE_TOKEN");
  if (!token) {
    return new Response(JSON.stringify({ error: "Server is missing AIRTABLE_TOKEN. Set it in Netlify Site settings > Environment variables." }), { status: 500 });
  }

  try {
    // --- Step 1: find this person if they're already a student. ---
    // Students is one record per person, so a returning student keeps their
    // record and Student ID and just gets a new Rotation. We match on any
    // email on file OR the same phone number with the same first or last
    // name. A partial match (same phone or same name only) still creates a
    // new record but flags it "Possible Duplicate" for the coordinator.
    const everyone: any[] = [];
    let offset = "";
    do {
      const { resp, data } = await airtableFetch(
        token,
        `${STUDENTS_BASE_ID}/${STUDENTS_TABLE_ID}?pageSize=100${offset ? `&offset=${offset}` : ""}` +
          ["Student Name", "First Name", "Last Name", "Email", "Phone Number", "Student ID"].map((f) => `&fields[]=${encodeURIComponent(f)}`).join("")
      );
      if (!resp.ok) {
        return new Response(JSON.stringify({ error: data?.error?.message || "Airtable lookup failed." }), { status: resp.status });
      }
      everyone.push(...(data.records || []));
      offset = data.offset || "";
    } while (offset);

    const emailLc = email.toLowerCase();
    const phone10 = phoneDigits(phone);
    const norm = (v: any) => (v || "").toString().trim().toLowerCase();
    const nameParts = (r: any) => {
      const f = r.fields || {};
      const [ln, fn] = (f["Student Name"] || "").split(",").map((x: string) => norm(x));
      return { first: norm(f["First Name"]) || fn || "", last: norm(f["Last Name"]) || ln || "" };
    };
    const sameFirst = (r: any) => !!firstName && nameParts(r).first.split(/\s+/)[0] === norm(firstName).split(/\s+/)[0];
    const sameLast = (r: any) => !!lastName && nameParts(r).last === norm(lastName);
    const emailMatch = (r: any) => splitEmails(r.fields?.["Email"]).includes(emailLc);
    const phoneMatch = (r: any) => !!phone10 && phoneDigits(r.fields?.["Phone Number"]) === phone10;
    const oldestFirst = (a: any, b: any) => (a.createdTime || "").localeCompare(b.createdTime || "");

    const strong = everyone
      .filter((r) => emailMatch(r) || (phoneMatch(r) && (sameFirst(r) || sameLast(r))))
      .sort(oldestFirst);
    const weak = strong.length ? [] : everyone.filter((r) => phoneMatch(r) || (sameFirst(r) && sameLast(r)));

    let studentRecordId: string | undefined = strong[0]?.id;
    let studentId: string;

    if (studentRecordId) {
      const existing = strong[0];
      // Returning student — reuse their existing record and Student ID. Keep
      // contact info fresh but never touch anything rotation-specific.
      studentId = existing.fields["Student ID"] && !/X/i.test(existing.fields["Student ID"])
        ? existing.fields["Student ID"]
        : uniqueStudentId(yy, phone, everyone, existing.id);

      const knownEmails = splitEmails(existing.fields?.["Email"]);
      const refreshFields: Record<string, any> = {
        "Phone Number": phone,
        "Current Address": (input.address || "").toString().trim(),
        "University / College": (input.university || "").toString().trim(),
        "Degree / Program": (input.program || "").toString().trim(),
        "University Supervisor Name": (input.supervisorName || "").toString().trim(),
        "University Supervisor Email": (input.supervisorEmail || "").toString().trim(),
      };
      // A new address is added alongside the old ones, so either signs in.
      if (!knownEmails.includes(emailLc)) refreshFields["Email"] = [existing.fields?.["Email"], email].filter(Boolean).join("; ");
      if (studentId !== existing.fields["Student ID"]) refreshFields["Student ID"] = studentId;
      Object.keys(refreshFields).forEach((k) => {
        if (refreshFields[k] === "") delete refreshFields[k];
      });

      const { resp: updateResp, data: updateData } = await airtableFetch(
        token,
        `${STUDENTS_BASE_ID}/${STUDENTS_TABLE_ID}/${studentRecordId}`,
        { method: "PATCH", body: JSON.stringify({ fields: refreshFields, typecast: true }) }
      );
      if (!updateResp.ok) {
        // Non-fatal — the student record still exists and links fine even if the refresh failed.
        console.error("Student refresh failed", updateData);
      }
    } else {
      // New student — create their one-time profile with identity/contact fields only.
      studentId = uniqueStudentId(yy, phone, everyone, null);

      const studentFields: Record<string, any> = {
        "Student Name": studentName,
        "First Name": firstName,
        "Last Name": lastName,
        "Student ID": studentId,
        "Email": email,
        "Phone Number": phone,
        "Current Address": (input.address || "").toString().trim(),
        "University / College": (input.university || "").toString().trim(),
        "Degree / Program": (input.program || "").toString().trim(),
        "University Supervisor Name": (input.supervisorName || "").toString().trim(),
        "University Supervisor Email": (input.supervisorEmail || "").toString().trim(),
        "Resume Link": (input.resumeLink || "").toString().trim(),
        "School Handbook Link": (input.handbookLink || "").toString().trim(),
        "Intake Timestamp": new Date().toISOString(),
        "Possible Duplicate": weak.length
          ? weak.map((r) => `${r.fields?.["Student Name"] || "?"} (${r.fields?.["Student ID"] || "no ID"}) — ${phoneMatch(r) ? "same phone" : "same name"}`).join("\n")
          : "",
      };
      Object.keys(studentFields).forEach((k) => {
        if (studentFields[k] === "" || studentFields[k] === null) delete studentFields[k];
      });

      const { resp: createResp, data: createData } = await airtableFetch(
        token,
        `${STUDENTS_BASE_ID}/${STUDENTS_TABLE_ID}`,
        { method: "POST", body: JSON.stringify({ records: [{ fields: studentFields }], typecast: true }) }
      );
      if (!createResp.ok) {
        return new Response(JSON.stringify({ error: createData?.error?.message || "Airtable rejected the submission." }), { status: createResp.status });
      }
      studentRecordId = createData?.records?.[0]?.id;
    }

    // --- Step 2: always create a fresh Rotation, linked to the student above. ---
    // Every submission — new student or returning — gets its own Rotation record,
    // which is where course, hours, dates, and status for THIS placement live.
    const rotationFields: Record<string, any> = {
      // Name only (no dates) so all of a student's rotations sort/group together.
      "Placement Label": studentName,
      "Student": studentRecordId ? [studentRecordId] : undefined,
      "Semester / Quarter": semesterQuarter,
      // University, Degree / Program and Student ID show on the
      // Rotation via lookup fields from the linked Student — not copied here.
      "Course Name": courseName,
      "Hours Goal": Number(input.hoursRequired) || null,
      "Requested Start Date": startDate || null,
      "Requested End Date": (input.endDate || "").toString() || null,
      "Clinical Focus / Objectives": (input.clinicalFocus || "").toString().trim(),
      "Special Notes": (input.specialNotes || "").toString().trim(),
      "Pipeline Status": "🟡 Inquiry Received",
      // Anything submitted through our website form counts as The Preceptor
      // Site, even if the student first came to us from a 3rd party.
      "Enrollment Source": "The Preceptor Site",
      [PRECEPTOR_FEE_FIELD]: (await currentPreceptorFee(token)) ?? undefined,
    };
    Object.keys(rotationFields).forEach((k) => {
      if (rotationFields[k] === "" || rotationFields[k] === null || rotationFields[k] === undefined) delete rotationFields[k];
    });

    const { resp: rotationResp, data: rotationData } = await airtableFetch(
      token,
      `${STUDENTS_BASE_ID}/${ROTATIONS_TABLE_ID}`,
      { method: "POST", body: JSON.stringify({ records: [{ fields: rotationFields }], typecast: true }) }
    );
    if (!rotationResp.ok) {
      // The student record is already saved at this point — surface the rotation
      // error but don't pretend the whole submission failed silently.
      return new Response(
        JSON.stringify({ error: rotationData?.error?.message || "Your info was saved, but we couldn't create the rotation record. Please contact your coordinator." }),
        { status: rotationResp.status }
      );
    }

    // --- Step 3: best-effort resume upload — attaches to the student's profile. ---
    // Note: uploads go through content.airtable.com, a different host than the
    // regular api.airtable.com calls above — do not route this through airtableFetch.
    let resumeUploadWarning: string | null = null;
    if (studentRecordId && input.resumeFile && input.resumeFile.base64) {
      try {
        const uploadResp = await fetch(
          `https://content.airtable.com/v0/${STUDENTS_BASE_ID}/${studentRecordId}/fldABGJevUP9LbewM/uploadAttachment`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              contentType: input.resumeFile.contentType || "application/octet-stream",
              file: input.resumeFile.base64,
              filename: input.resumeFile.filename || "resume",
            }),
          }
        );
        if (!uploadResp.ok) {
          resumeUploadWarning = "Your info was saved, but the resume file didn't upload. Please email it to your coordinator directly.";
        }
      } catch {
        resumeUploadWarning = "Your info was saved, but the resume file didn't upload. Please email it to your coordinator directly.";
      }
    }

    return new Response(JSON.stringify({ ok: true, studentId, resumeUploadWarning }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err?.message || "Proxy error" }), { status: 502 });
  }
};

export const config: Config = {
  path: "/.netlify/functions/intake-submit",
};

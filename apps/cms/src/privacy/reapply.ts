import type { Payload } from "payload";

import { eraseBlockers, erasePersonalRecord, personalDataCollections, type PersonalRecord } from "./personalData";
import { subjectHash } from "./subject";

const idOf = (value: unknown) => (value && typeof value === "object" ? (value as { id: unknown }).id : value);

/**
 * Erases again everyone a completed erasure request covered, on the site that request was for. For after a restore
 * (scripts/reapplyErasures.ts). `blocked` lists what couldn't be erased yet, in words for the operator.
 */
export async function reapplyErasures(payload: Payload, secret: string) {
  const all = async (collection: string, where?: Record<string, unknown>) => {
    const docs: (Record<string, unknown> & { id: number | string })[] = [];
    for (let page = 1; ; page++) {
      const res = await payload.find({ collection: collection as never, where: where as never, sort: "id", limit: 200, page, depth: 0, overrideAccess: true });
      docs.push(...(res.docs as unknown as typeof docs));
      if (!res.hasNextPage) return docs;
    }
  };

  const requests = await all("privacy-requests", {
    and: [{ status: { equals: "completed" } }, { subjectHash: { exists: true } }, { type: { in: ["erasure", "withdraw-consent"] } }],
  });
  const erased = new Set(requests.map((r) => `${idOf(r.site)}:${r.subjectHash}`));
  const wasErased = (site: unknown, value: unknown) => typeof value === "string" && value.includes("@") && erased.has(`${idOf(site)}:${subjectHash(secret, value)}`);

  // Collected first, erased after: deleting while paging would shift the pages.
  const submissions = (await all("form-submissions")).filter((s) => ((s.submissionData as { value?: unknown }[] | null) ?? []).some((row) => wasErased(s.site, row.value)));
  const records: PersonalRecord[] = [];
  for (const collection of personalDataCollections(payload.config as never)) {
    for (const doc of await all(collection.slug)) if (wasErased(doc.site, doc[collection.declaration.emailField])) records.push({ ...collection, doc });
  }

  const blocked = eraseBlockers(records);
  const free = records.filter((r) => eraseBlockers([r]).length === 0);
  for (const s of submissions) await payload.delete({ collection: "form-submissions", id: s.id, overrideAccess: true });
  for (const r of free) await erasePersonalRecord(payload, r);
  return { fingerprints: erased.size, submissions: submissions.length, records: free.length, blocked };
}

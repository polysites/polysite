import type { Payload } from "payload";

import { normalizeEmail } from "./subject";

// Privacy requests reach a plugin's records through a declaration the plugin puts on its own collection:
//
//     { slug: "event-rsvps", ..., custom: { polysite: { personalData: { emailField: "email", toExport: (doc) => ({ ... }) } } } }
//
// The core then finds, exports and erases that person's records with the form submissions. The collection must belong to a
// site (have the `site` field), because a request only ever reaches its own site.

type Doc = Record<string, unknown> & { id: number | string };

export interface PersonalDataDeclaration {
  /** The top-level field that holds the person's email address. */
  emailField: string;
  /** What the person receives when they ask for a copy. `doc` is read one level deep. */
  toExport: (doc: Doc) => Record<string, unknown>;
  /** Why this record can't be erased yet (a payment under way, say), in words for staff. While it can't, nothing is erased. */
  eraseBlocked?: (doc: Doc) => string | undefined;
  /** Removes the person from the record. Without it the record is deleted. It must leave no email address behind. */
  erase?: (args: { payload: Payload; doc: Doc }) => Promise<unknown>;
}

export interface PersonalRecord {
  slug: string;
  label: string;
  declaration: PersonalDataDeclaration;
  doc: Doc;
}

type ConfigLike = { collections?: Array<{ slug: string; custom?: unknown; labels?: { plural?: unknown } }> };

export function personalDataCollections(config: ConfigLike): Omit<PersonalRecord, "doc">[] {
  return (config.collections ?? []).flatMap((c) => {
    const declaration = (c.custom as { polysite?: { personalData?: PersonalDataDeclaration } } | undefined)?.polysite?.personalData;
    return declaration ? [{ slug: c.slug, label: typeof c.labels?.plural === "string" ? c.labels.plural : c.slug, declaration }] : [];
  });
}

/** Every record of one person on one site. The address is compared without regard to capitals: a plugin may keep it as it was typed. */
export async function findPersonalRecords(payload: Payload, siteId: number | string, email: string): Promise<PersonalRecord[]> {
  const found: PersonalRecord[] = [];
  for (const collection of personalDataCollections(payload.config as ConfigLike)) {
    const { emailField } = collection.declaration;
    for (let page = 1; ; page++) {
      const res = await payload.find({
        collection: collection.slug as never,
        // `like` ignores capitals but also matches longer addresses, so the exact comparison is made below.
        where: { and: [{ site: { equals: siteId } }, { [emailField]: { like: email } }] },
        sort: "id",
        depth: 1,
        limit: 200,
        page,
        overrideAccess: true,
      });
      for (const doc of res.docs as unknown as Doc[]) {
        const value = doc[emailField];
        if (typeof value === "string" && normalizeEmail(value) === normalizeEmail(email)) found.push({ ...collection, doc });
      }
      if (!res.hasNextPage) break;
    }
  }
  return found;
}

export function eraseBlockers(records: PersonalRecord[]): string[] {
  return records.flatMap(({ declaration, doc }) => declaration.eraseBlocked?.(doc) ?? []);
}

export async function erasePersonalRecord(payload: Payload, { slug, declaration, doc }: PersonalRecord): Promise<void> {
  if (declaration.erase) await declaration.erase({ payload, doc });
  else await payload.delete({ collection: slug as never, id: doc.id, overrideAccess: true });
}

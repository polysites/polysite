// After restoring a backup, run this to erase again anyone who asked to be erased
// since that backup was taken. A restore brings back every record that was in the
// backup, including the ones erased afterwards on request, so without this a
// restore would quietly undo erasures.
//
// It compares the fingerprints kept on completed erasure requests (never the email
// addresses) with the form submissions, and the plugin records that hold personal
// information, of the site each request was for (src/privacy/reapply.ts).
//
// Run in the CMS container: npx payload run scripts/reapplyErasures.ts
import { getPayload } from "payload";

import config from "../src/payload.config";
import { reapplyErasures } from "../src/privacy/reapply";

// Top-level await: `payload run` exits as soon as this module's import() resolves,
// so a fire-and-forget call would never get to run (see seedDevData.ts).
try {
  const payload = await getPayload({ config });
  const done = await reapplyErasures(payload, process.env.PAYLOAD_SECRET || "");
  console.log(`${done.fingerprints} erasure fingerprint(s) on record`);
  console.log(`Erased ${done.submissions} submission(s) and ${done.records} other record(s) belonging to people who had asked to be erased`);
  for (const reason of done.blocked) console.error(`Not erased yet: ${reason}`);
  if (done.blocked.length > 0) console.error("Run this again once the above is settled.");
  process.exit(done.blocked.length > 0 ? 1 : 0);
} catch (err) {
  console.error(err);
  process.exit(1);
}

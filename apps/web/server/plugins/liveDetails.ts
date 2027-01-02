import { liveDetails } from "../utils/liveDetails";

export default defineNitroPlugin(() => {
  if (process.env.REDIS_URL) liveDetails.connect(process.env.REDIS_URL);
});

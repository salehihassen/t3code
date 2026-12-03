import * as Effect from "effect/Effect";

import * as KaneoApi from "./KaneoApi.ts";
import * as KaneoIssueTracker from "./KaneoIssueTracker.ts";

/**
 * The Kaneo tracker over its own REST client. Needs the platform HttpClient, and the server's
 * `IssueTrackerHost` for the site and API key saved in Settings.
 */
export const make = KaneoIssueTracker.make.pipe(
  Effect.provideServiceEffect(KaneoApi.KaneoApi, KaneoApi.make),
);

import { IssueTrackerKind } from "@t3tools/contracts";

export const KANEO_KIND = IssueTrackerKind.make("kaneo");
export const KANEO_HOST = "kaneo";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const RESERVED_ROOT_SEGMENTS = new Set(["api", "dashboard"]);
const TICKET_KEY_PATTERN = /^([A-Za-z0-9][A-Za-z0-9_-]*)-([1-9][0-9]*)$/;

export function isAllowedKaneoUrl(url: URL): boolean {
  const hostname = url.hostname.toLowerCase();
  const isLoopback = LOOPBACK_HOSTS.has(hostname);
  if (url.protocol === "https:") return isLoopback || hostname.includes(".");
  return url.protocol === "http:" && isLoopback;
}

/**
 * Recognizes Kaneo task URLs:
 * - `https://<site>/<workspaceSlug>/task/<PROJECT>-<n>[/<titleSlug>]`
 * - `https://<site>/dashboard/workspace/<workspaceId>/project/<projectId>/task/<taskId>`
 *
 * Keeps `url.host` as `workspace` so links only resolve against the connected Kaneo instance.
 */
export function parseKaneoIssueUrl(url: URL) {
  if (!isAllowedKaneoUrl(url)) return null;
  const segments = url.pathname.split("/").filter((segment) => segment.length > 0);
  const workspace = url.host.toLowerCase();

  // `/dashboard/workspace/<workspaceId>/project/<projectId>/task/<taskId>` (7 segments)
  if (
    segments.length === 7 &&
    segments[0] === "dashboard" &&
    segments[1] === "workspace" &&
    segments[3] === "project" &&
    segments[5] === "task"
  ) {
    const workspaceId = segments[2]!;
    const projectId = segments[4]!;
    const taskId = segments[6]!;
    return {
      host: KANEO_HOST,
      workspace,
      scope: `${workspaceId}/${projectId}`,
      key: taskId,
    };
  }

  // `/<workspaceSlug>/task/<PROJECT>-<n>[/<titleSlug>]`
  if ((segments.length === 3 || segments.length === 4) && segments[1] === "task") {
    const workspaceSlug = segments[0]!;
    if (RESERVED_ROOT_SEGMENTS.has(workspaceSlug.toLowerCase())) return null;
    const rawKey = segments[2]!;
    const match = TICKET_KEY_PATTERN.exec(rawKey);
    if (match === null) return null;
    const projectSlug = match[1]!;
    return {
      host: KANEO_HOST,
      workspace,
      scope: `${workspaceSlug}/${projectSlug}`,
      key: `${projectSlug}-${match[2]!}`,
    };
  }

  return null;
}

/**
 * Kaneo as an issue tracker. A scope is `<workspaceSlug>/<projectSlug>` (for example `team/WORK`),
 * keeping projects with the same slug in different workspaces distinct, and an issue key is its
 * ticket identifier (`WORK-123`). A status is closed when its column has `isFinal: true` or the
 * task is archived.
 */
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  type IssueActor,
  type IssueCapabilities,
  type IssueComment,
  type IssueEvent,
  type IssueLabel,
  type IssueState,
  type IssueViewerPermissions,
  type StandaloneIssueTrackerDescriptor,
} from "@t3tools/contracts";
import type {
  IssueTrackerError,
  StandaloneIssueTrackerApi,
  TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import { KANEO_HOST, parseKaneoIssueUrl } from "../shared/issueUrl.ts";
import * as KaneoApi from "./KaneoApi.ts";

const DESCRIPTOR: StandaloneIssueTrackerDescriptor = {
  tracker: KaneoApi.KIND,
  displayName: "Kaneo",
  host: KANEO_HOST,
  scopeNoun: "project",
  credential: {
    label: "API key",
    helpUrl: null,
    fields: [{ key: "site", label: "Site", placeholder: "kaneo.example.com" }],
  },
};

const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: false,
  templates: false,
  linkedPullRequests: false,
  events: true,
  search: true,
};

const VIEWER_PERMISSIONS: IssueViewerPermissions = {
  setState: true,
  comment: true,
  edit: true,
  labels: true,
  assignees: true,
};

const COMMENTS_PAGE = 50;
const BOARD_PAGE_LIMIT = 100;
const SEARCH_LIMIT = 50;
const MAX_LIST_SCAN_PAGES = 5;
const PROJECT_CATALOG_TTL_MS = 60_000;
const TICKET_KEY_PATTERN = /^([A-Za-z0-9][A-Za-z0-9_-]*)-([1-9]\d*)$/u;

interface ResolvedProject {
  readonly workspace: KaneoApi.KaneoWorkspace;
  readonly project: KaneoApi.KaneoProject;
}

function iso(value: string): string {
  return Option.match(DateTime.make(value), {
    onNone: () => value,
    onSome: DateTime.formatIso,
  });
}

function sameText(a: string | null | undefined, b: string): boolean {
  return a != null && a.trim().toLowerCase() === b.trim().toLowerCase();
}

function toActor(user: {
  readonly id: string;
  readonly name?: string | null | undefined;
  readonly email?: string | null | undefined;
  readonly image?: string | null | undefined;
}): IssueActor {
  const name = user.name?.trim() || null;
  const email = user.email?.trim() || null;
  return {
    login: name ?? email ?? user.id,
    name,
    avatarUrl: user.image ?? null,
  };
}

function matchesMember(member: KaneoApi.KaneoMember, named: string): boolean {
  return member.id === named || sameText(member.name, named) || sameText(member.email, named);
}

function sortColumns(
  columns: ReadonlyArray<KaneoApi.KaneoColumn>,
): ReadonlyArray<KaneoApi.KaneoColumn> {
  return columns.toSorted((a, b) => a.position - b.position);
}

interface StateEntry {
  readonly slug: string;
  readonly state: IssueState;
}

/** Board columns in position order, with virtual `planned` (Backlog) and optional `archived`. */
function buildStates(
  columns: ReadonlyArray<KaneoApi.KaneoColumn>,
  currentStatus?: string,
): ReadonlyArray<StateEntry> {
  const ordered = sortColumns(columns);
  const entries: StateEntry[] = [];
  const hasSlug = (slug: string) =>
    ordered.some((column) => column.slug.toLowerCase() === slug.toLowerCase());

  if (!hasSlug("planned")) {
    entries.push({ slug: "planned", state: { category: "open", name: "Planned" } });
  }
  for (const column of ordered) {
    entries.push({
      slug: column.slug,
      state: column.isFinal
        ? { category: "closed", name: column.name, closeReason: "completed" }
        : { category: "open", name: column.name },
    });
  }
  if (!hasSlug("archived") && currentStatus?.toLowerCase() === "archived") {
    entries.push({
      slug: "archived",
      state: { category: "closed", name: "Archived", closeReason: "archived" },
    });
  }
  return entries;
}

function resolveState(status: string, columns: ReadonlyArray<KaneoApi.KaneoColumn>): IssueState {
  const lower = status.trim().toLowerCase();
  const column = columns.find((candidate) => candidate.slug.toLowerCase() === lower);
  if (column !== undefined) {
    return column.isFinal
      ? { category: "closed", name: column.name, closeReason: "completed" }
      : { category: "open", name: column.name };
  }
  if (lower === "planned") return { category: "open", name: "Planned" };
  if (lower === "archived") {
    return { category: "closed", name: "Archived", closeReason: "archived" };
  }
  return { category: "open", name: status.trim() || "Open" };
}

function taskKey(projectSlug: string, number: number | null | undefined, taskId: string): string {
  return number != null && Number.isInteger(number) && number > 0
    ? `${projectSlug}-${number}`
    : taskId;
}

function taskUrl(
  origin: string,
  workspace: KaneoApi.KaneoWorkspace,
  project: KaneoApi.KaneoProject,
  task: { readonly id: string; readonly number?: number | null | undefined },
): string {
  if (task.number != null && Number.isInteger(task.number) && task.number > 0) {
    return `${origin}/${encodeURIComponent(workspace.slug)}/task/${encodeURIComponent(`${project.slug}-${task.number}`)}`;
  }
  return `${origin}/dashboard/workspace/${encodeURIComponent(workspace.id)}/project/${encodeURIComponent(project.id)}/task/${encodeURIComponent(task.id)}`;
}

function workspaceReusableLabels(
  labels: ReadonlyArray<KaneoApi.KaneoLabel>,
): ReadonlyArray<KaneoApi.KaneoLabel> {
  return labels.filter(
    (label) => (label.taskId == null || label.taskId === "") && label.deletionStartedAt == null,
  );
}

function toIssueLabel(label: {
  readonly name: string;
  readonly color?: string | null | undefined;
}): IssueLabel {
  return { name: label.name, color: label.color ?? null };
}

function parseListCursor(cursor: string | undefined): {
  readonly page: number;
  readonly skip: number;
} {
  if (cursor === undefined) return { page: 1, skip: 0 };
  const match = /^([1-9]\d*)(?::(\d+))?$/u.exec(cursor.trim());
  if (match === null) return { page: 1, skip: 0 };
  return { page: Number(match[1]), skip: match[2] === undefined ? 0 : Number(match[2]) };
}

function readEventField(eventData: unknown, key: string): string | null {
  if (typeof eventData !== "object" || eventData === null) return null;
  const value = (eventData as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function toEvents(
  activities: ReadonlyArray<KaneoApi.KaneoActivity>,
  columns: ReadonlyArray<KaneoApi.KaneoColumn>,
  membersById: ReadonlyMap<string, KaneoApi.KaneoMember>,
): IssueEvent[] {
  const events: IssueEvent[] = [];
  const actorFor = (activity: KaneoApi.KaneoActivity): IssueActor | null => {
    if (activity.userId) {
      const member = membersById.get(activity.userId);
      if (member !== undefined) return toActor(member);
    }
    if (activity.externalUserName?.trim()) {
      return {
        login: activity.externalUserName.trim(),
        name: activity.externalUserName.trim(),
        avatarUrl: activity.externalUserAvatar ?? null,
      };
    }
    return null;
  };
  const labelForMember = (idOrName: string | null) => {
    if (idOrName === null) return null;
    const member = membersById.get(idOrName);
    return member ? toActor(member).login : idOrName;
  };

  for (const activity of activities) {
    const push = (kind: IssueEvent["kind"], detail: string | null) =>
      events.push({
        id: activity.id,
        kind,
        actor: actorFor(activity),
        createdAt: iso(activity.createdAt),
        detail,
      });

    switch (activity.type) {
      case "status_changed": {
        const oldStatus = readEventField(activity.eventData, "oldStatus");
        const newStatus = readEventField(activity.eventData, "newStatus");
        if (newStatus === null) break;
        const nextState = resolveState(newStatus, columns);
        const prevClosed =
          oldStatus !== null && resolveState(oldStatus, columns).category === "closed";
        const kind: IssueEvent["kind"] =
          nextState.category === "closed" ? "closed" : prevClosed ? "reopened" : "state-changed";
        push(kind, nextState.name);
        break;
      }
      case "title_changed": {
        const newTitle = readEventField(activity.eventData, "newTitle");
        if (newTitle !== null) push("renamed", newTitle);
        break;
      }
      case "assignee_changed": {
        const assignee = labelForMember(
          readEventField(activity.eventData, "newAssignee") ??
            readEventField(activity.eventData, "newAssigneeId") ??
            readEventField(activity.eventData, "assigneeName") ??
            readEventField(activity.eventData, "userId"),
        );
        push("assigned", assignee);
        break;
      }
      case "unassigned": {
        const previous = labelForMember(
          readEventField(activity.eventData, "oldAssignee") ??
            readEventField(activity.eventData, "oldAssigneeId") ??
            readEventField(activity.eventData, "assigneeName"),
        );
        push("unassigned", previous);
        break;
      }
    }
  }

  return events;
}

function toComment(
  comment: KaneoApi.KaneoComment,
  membersById: ReadonlyMap<string, KaneoApi.KaneoMember>,
): IssueComment {
  const member = membersById.get(comment.userId);
  const author: IssueActor =
    member !== undefined
      ? toActor(member)
      : toActor({
          id: comment.userId,
          name: comment.user?.name ?? null,
          image: comment.user?.image ?? null,
        });
  return {
    id: comment.id,
    author,
    body: comment.content,
    createdAt: iso(comment.createdAt),
    url: null,
  };
}

function compareDescIso(a: string, b: string): number {
  return b.localeCompare(a);
}

function collectBoardTasks(
  pages: ReadonlyArray<KaneoApi.KaneoBoardResponse>,
): KaneoApi.KaneoBoardTask[] {
  const byId = new Map<string, KaneoApi.KaneoBoardTask>();
  for (const page of pages) {
    const tasks = [
      ...page.data.columns.flatMap((column) => column.tasks),
      ...page.data.plannedTasks,
      ...page.data.archivedTasks,
    ];
    for (const task of tasks) {
      const existing = byId.get(task.id);
      if (existing === undefined) {
        byId.set(task.id, task);
      } else if ((task.labels?.length ?? 0) > 0) {
        const merged = new Map(
          [...(existing.labels ?? []), ...(task.labels ?? [])].map((label) => [label.id, label]),
        );
        byId.set(task.id, { ...existing, labels: [...merged.values()] });
      }
    }
  }
  return [...byId.values()].toSorted(
    (a, b) =>
      compareDescIso(iso(a.createdAt), iso(b.createdAt)) || (b.number ?? 0) - (a.number ?? 0),
  );
}

export const make: Effect.Effect<StandaloneIssueTrackerApi, never, KaneoApi.KaneoApi> = Effect.gen(
  function* () {
    const kaneo = yield* KaneoApi.KaneoApi;

    const notFound = (operation: string) =>
      KaneoApi.fail(
        operation,
        "not-found",
        "Kaneo has no task by that key, or this account cannot see it.",
      );

    interface ProjectCatalog {
      readonly workspaces: ReadonlyArray<KaneoApi.KaneoWorkspace>;
      readonly projects: ReadonlyArray<ResolvedProject>;
    }
    const projectCatalogCache = new Map<
      string,
      { readonly expiresAt: number; readonly value: ProjectCatalog }
    >();

    const fetchAllProjects = (
      credential?: Parameters<KaneoApi.KaneoApi["Service"]["workspaces"]>[0],
    ): Effect.Effect<ProjectCatalog, IssueTrackerError> =>
      kaneo
        .workspaces(credential)
        .pipe(
          Effect.flatMap((workspaces) =>
            Effect.forEach(
              workspaces,
              (workspace) =>
                kaneo
                  .projects(workspace.id, credential)
                  .pipe(
                    Effect.map((projects) =>
                      projects.map((project): ResolvedProject => ({ workspace, project })),
                    ),
                  ),
              { concurrency: 4 },
            ).pipe(Effect.map((groups) => ({ workspaces, projects: groups.flat() }))),
          ),
        );

    const listAllProjects = Effect.fn("KaneoIssueTracker.listAllProjects")(function* (
      refresh = false,
    ): Effect.fn.Return<ProjectCatalog & { readonly fromCache: boolean }, IssueTrackerError> {
      const [origin, accountId, now] = yield* Effect.all([
        kaneo.origin,
        IssueTrackerHost.IssueTrackerAccount,
        Clock.currentTimeMillis,
      ]);
      const cacheKey = `${origin}\u0000${accountId ?? ""}`;
      if (!refresh) {
        const cached = projectCatalogCache.get(cacheKey);
        if (cached !== undefined && cached.expiresAt > now) {
          return { ...cached.value, fromCache: true };
        }
      }
      const fresh = yield* fetchAllProjects();
      projectCatalogCache.set(cacheKey, {
        expiresAt: now + PROJECT_CATALOG_TTL_MS,
        value: fresh,
      });
      return { ...fresh, fromCache: false };
    });

    const matchProject = (
      operation: string,
      projects: ReadonlyArray<ResolvedProject>,
      trimmed: string,
    ): Effect.Effect<ResolvedProject, IssueTrackerError> => {
      const slash = trimmed.indexOf("/");
      if (slash !== -1) {
        const workspacePart = trimmed.slice(0, slash).trim();
        const projectPart = trimmed.slice(slash + 1).trim();
        const exact = projects.find(
          ({ workspace, project }) =>
            (sameText(workspace.slug, workspacePart) || workspace.id === workspacePart) &&
            (sameText(project.slug, projectPart) || project.id === projectPart),
        );
        return exact !== undefined
          ? Effect.succeed(exact)
          : Effect.fail(
              KaneoApi.fail(operation, "not-found", `No Kaneo project matches "${trimmed}".`),
            );
      }

      const byId = projects.find(({ project }) => project.id === trimmed);
      if (byId !== undefined) return Effect.succeed(byId);

      const bySlug = projects.filter(({ project }) => sameText(project.slug, trimmed));
      if (bySlug.length === 1) return Effect.succeed(bySlug[0]!);
      if (bySlug.length > 1) {
        const names = bySlug
          .map(({ workspace, project }) => `${workspace.slug}/${project.slug}`)
          .join(", ");
        return Effect.fail(
          KaneoApi.fail(
            operation,
            "failed",
            `Multiple Kaneo projects use "${trimmed}". Use one of: ${names}.`,
          ),
        );
      }
      return Effect.fail(
        KaneoApi.fail(operation, "not-found", `No Kaneo project matches "${trimmed}".`),
      );
    };

    /**
     * Resolves a scope written as `<workspaceSlug>/<projectSlug>`, `<workspaceId>/<projectId>`,
     * an unambiguous `<projectSlug>`, or a Kaneo project id.
     */
    const resolveProject = Effect.fn("KaneoIssueTracker.resolveProject")(function* (
      operation: string,
      scope: string,
      refresh = false,
    ): Effect.fn.Return<ResolvedProject, IssueTrackerError> {
      const trimmed = scope.trim();
      const first = yield* listAllProjects(refresh);
      return yield* matchProject(operation, first.projects, trimmed).pipe(
        Effect.catchIf(
          (error) => first.fromCache && error.reason === "not-found",
          () =>
            listAllProjects(true).pipe(
              Effect.flatMap((fresh) => matchProject(operation, fresh.projects, trimmed)),
            ),
        ),
      );
    });

    const findTask = Effect.fn("KaneoIssueTracker.findTask")(function* (
      operation: string,
      input: { readonly scope: string; readonly key: string },
      requireInScope: boolean,
    ): Effect.fn.Return<
      { readonly task: KaneoApi.KaneoTaskDetail; readonly resolved: ResolvedProject },
      IssueTrackerError
    > {
      const key = input.key.trim();
      if (key.length === 0) return yield* notFound(operation);

      const resolvedScope = yield* resolveProject(operation, input.scope).pipe(
        Effect.catchIf(
          (error) => !requireInScope && error.reason === "not-found",
          () => Effect.succeed(null),
        ),
      );

      const ticketMatch = TICKET_KEY_PATTERN.exec(key);
      const task =
        ticketMatch !== null
          ? yield* kaneo.getTaskByTicketId({
              ticketId: key,
              workspaceId: resolvedScope?.workspace.id,
              projectId: requireInScope ? resolvedScope?.project.id : undefined,
            })
          : yield* kaneo.getTask(key);

      if (resolvedScope !== null && task.projectId === resolvedScope.project.id) {
        return { task, resolved: resolvedScope };
      }

      if (requireInScope && resolvedScope !== null) {
        return yield* KaneoApi.fail(
          operation,
          "failed",
          `${key} does not belong to Kaneo project ${resolvedScope.workspace.slug}/${resolvedScope.project.slug}.`,
        );
      }

      const { projects } = yield* listAllProjects();
      const owner = projects.find(({ project }) => project.id === task.projectId);
      if (owner === undefined) return yield* notFound(operation);
      return { task, resolved: owner };
    });

    const resolveMemberId = Effect.fn("KaneoIssueTracker.resolveMemberId")(function* (
      operation: string,
      workspaceId: string,
      assignees: ReadonlyArray<string>,
    ): Effect.fn.Return<string | null, IssueTrackerError> {
      const [first, ...rest] = assignees;
      if (first === undefined) return null;
      if (rest.length > 0) {
        return yield* KaneoApi.fail(operation, "failed", "A Kaneo task has one assignee at most.");
      }
      const members = yield* kaneo.members(workspaceId);
      const match = members.find((member) => matchesMember(member, first));
      if (match === undefined) {
        return yield* KaneoApi.fail(
          operation,
          "failed",
          `"${first}" is not a member of this Kaneo workspace.`,
        );
      }
      return match.id;
    });

    const resolveWorkspaceLabels = Effect.fn("KaneoIssueTracker.resolveWorkspaceLabels")(function* (
      operation: string,
      workspaceId: string,
      names: ReadonlyArray<string>,
    ): Effect.fn.Return<ReadonlyArray<KaneoApi.KaneoLabel>, IssueTrackerError> {
      if (names.length === 0) return [];
      const catalog = workspaceReusableLabels(yield* kaneo.workspaceLabels(workspaceId));
      const seen = new Set<string>();
      const matched: KaneoApi.KaneoLabel[] = [];
      for (const raw of names) {
        const label = catalog.find((candidate) => sameText(candidate.name, raw));
        if (label === undefined) {
          return yield* KaneoApi.fail(
            operation,
            "failed",
            `Kaneo has no label named "${raw}" in this workspace.`,
          );
        }
        if (!seen.has(label.id)) {
          seen.add(label.id);
          matched.push(label);
        }
      }
      return matched;
    });

    const fetchBoardPageWithRelated = Effect.fn("KaneoIssueTracker.fetchBoardPageWithRelated")(
      function* (input: {
        readonly projectId: string;
        readonly page: number;
        readonly limit: number;
        readonly assigneeId?: string | undefined;
      }) {
        const first = yield* kaneo.listTasks({
          projectId: input.projectId,
          page: input.page,
          limit: input.limit,
          assigneeId: input.assigneeId,
          sortBy: "createdAt",
          sortOrder: "desc",
        });
        const relatedTotal = first.pagination.relatedTotalPages ?? 1;
        if (relatedTotal <= 1) {
          return { tasks: collectBoardTasks([first]), pagination: first.pagination };
        }
        const rest = yield* Effect.forEach(
          Array.from({ length: relatedTotal - 1 }, (_, index) => index + 2),
          (relatedPage) =>
            kaneo.listTasks({
              projectId: input.projectId,
              page: input.page,
              limit: input.limit,
              relatedPage,
              assigneeId: input.assigneeId,
              sortBy: "createdAt",
              sortOrder: "desc",
            }),
          { concurrency: 4 },
        );
        return { tasks: collectBoardTasks([first, ...rest]), pagination: first.pagination };
      },
    );

    const boardTaskToSummary = (
      task: KaneoApi.KaneoBoardTask,
      resolved: ResolvedProject,
      origin: string,
      columns: ReadonlyArray<KaneoApi.KaneoColumn>,
      membersById: ReadonlyMap<string, KaneoApi.KaneoMember>,
    ): TrackerIssueSummary => {
      const assigneeId = task.assigneeId ?? task.userId ?? null;
      const member = assigneeId === null ? undefined : membersById.get(assigneeId);
      const assignee: IssueActor | null =
        assigneeId === null
          ? null
          : member !== undefined
            ? toActor(member)
            : toActor({
                id: assigneeId,
                name: task.assigneeName ?? null,
                image: task.assigneeImage ?? null,
              });
      const state = resolveState(task.status, columns);
      const createdAt = iso(task.createdAt);
      const displayKey = taskKey(resolved.project.slug, task.number, task.id);
      return {
        key: displayKey,
        displayKey,
        title: task.title,
        url: taskUrl(origin, resolved.workspace, resolved.project, task),
        author: null,
        state,
        createdAt,
        updatedAt: createdAt,
        closedAt: null,
        assignees: assignee === null ? [] : [assignee],
        labels: (task.labels ?? []).map(toIssueLabel),
        commentCount: 0,
      };
    };

    const api: StandaloneIssueTrackerApi = {
      kind: KaneoApi.KIND,
      capabilities: CAPABILITIES,
      standalone: DESCRIPTOR,
      parseIssueUrl: parseKaneoIssueUrl,

      probeCredential: (credential) =>
        Effect.all([kaneo.me(credential), fetchAllProjects(credential)], { concurrency: 2 }).pipe(
          Effect.map(([me, { workspaces, projects }]) => {
            const origin = KaneoApi.siteOrigin(credential.fields["site"] ?? "");
            const multiWorkspace = workspaces.length > 1;
            const active = projects.filter(({ project }) => project.archivedAt == null);
            return {
              account: me.name?.trim() || me.email?.trim() || me.id,
              workspace: origin === null ? undefined : URL.parse(origin)?.host.toLowerCase(),
              scopes: active.flatMap(({ workspace, project }) =>
                workspace.slug.trim() && project.slug.trim() && project.name.trim()
                  ? [
                      {
                        key: `${workspace.slug}/${project.slug}`,
                        name: multiWorkspace ? `${workspace.name} / ${project.name}` : project.name,
                      },
                    ]
                  : [],
              ),
            };
          }),
        ),

      getViewer: () => kaneo.me().pipe(Effect.map((me) => toActor(me).login)),

      listIssues: Effect.fn("KaneoIssueTracker.listIssues")(function* (input) {
        const resolved = yield* resolveProject("listIssues", input.scope, input.refresh === true);
        const [origin, columns, members] = yield* Effect.all(
          [kaneo.origin, kaneo.columns(resolved.project.id), kaneo.members(resolved.workspace.id)],
          { concurrency: 3 },
        );
        const membersById = new Map(members.map((member) => [member.id, member]));

        // Kaneo board listings do not expose creator or @mention metadata.
        if (input.involvement === "authored" || input.involvement === "mentioned") {
          return { items: [], nextCursor: null };
        }

        let assigneeId: string | undefined;
        if (input.assignee !== undefined) {
          const matched = members.find((member) => matchesMember(member, input.assignee!));
          if (matched === undefined) return { items: [], nextCursor: null };
          assigneeId = matched.id;
        }
        if (input.involvement === "assigned") {
          const me = yield* kaneo.me();
          if (assigneeId !== undefined && assigneeId !== me.id) {
            return { items: [], nextCursor: null };
          }
          assigneeId = me.id;
        }

        const wantedLabels = (input.labels ?? []).map((label) => label.trim().toLowerCase());
        const matchesSummary = (summary: TrackerIssueSummary) => {
          if (input.state !== "all" && summary.state.category !== input.state) return false;
          if (
            wantedLabels.length > 0 &&
            !wantedLabels.every((wanted) =>
              summary.labels.some((label) => label.name.trim().toLowerCase() === wanted),
            )
          ) {
            return false;
          }
          return true;
        };

        if (input.query !== undefined) {
          const trimmedQuery = input.query.trim();
          const escapedSlug = resolved.project.slug.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
          const reference = new RegExp(`^(?:${escapedSlug}-|#)?([1-9]\\d*)$`, "iu").exec(
            trimmedQuery,
          );
          const [directTask, searchResults, allWorkspaceLabels] = yield* Effect.all(
            [
              reference === null
                ? Effect.succeed(null)
                : kaneo
                    .getTaskByTicketId({
                      ticketId: `${resolved.project.slug}-${reference[1]!}`,
                      workspaceId: resolved.workspace.id,
                      projectId: resolved.project.id,
                    })
                    .pipe(
                      Effect.catchIf(
                        (error) => error.reason === "not-found",
                        () => Effect.succeed(null),
                      ),
                    ),
              kaneo.searchTasks({
                workspaceId: resolved.workspace.id,
                projectId: resolved.project.id,
                query: trimmedQuery,
                limit: SEARCH_LIMIT,
              }),
              kaneo.workspaceLabels(resolved.workspace.id),
            ],
            { concurrency: 3 },
          );

          const labelsByTaskId = new Map<string, IssueLabel[]>();
          for (const label of allWorkspaceLabels) {
            if (!label.taskId || label.deletionStartedAt != null) continue;
            const list = labelsByTaskId.get(label.taskId) ?? [];
            list.push(toIssueLabel(label));
            labelsByTaskId.set(label.taskId, list);
          }

          const seenIds = new Set<string>();
          const items: TrackerIssueSummary[] = [];

          const pushTask = (item: {
            readonly id: string;
            readonly title: string;
            readonly number?: number | null | undefined;
            readonly status?: string | null | undefined;
            readonly createdAt: string;
            readonly userId?: string | null | undefined;
            readonly userName?: string | null | undefined;
          }) => {
            if (seenIds.has(item.id)) return;
            seenIds.add(item.id);
            if (assigneeId !== undefined && item.userId !== assigneeId) return;
            const member = item.userId ? membersById.get(item.userId) : undefined;
            const assignee = item.userId
              ? member !== undefined
                ? toActor(member)
                : toActor({ id: item.userId, name: item.userName ?? null })
              : null;
            const createdAt = iso(item.createdAt);
            const displayKey = taskKey(resolved.project.slug, item.number, item.id);
            const summary: TrackerIssueSummary = {
              key: displayKey,
              displayKey,
              title: item.title,
              url: taskUrl(origin, resolved.workspace, resolved.project, item),
              author: null,
              state: resolveState(item.status ?? "planned", columns),
              createdAt,
              updatedAt: createdAt,
              closedAt: null,
              assignees: assignee === null ? [] : [assignee],
              labels: labelsByTaskId.get(item.id) ?? [],
              commentCount: 0,
            };
            if (matchesSummary(summary)) items.push(summary);
          };

          if (directTask !== null) {
            pushTask({
              id: directTask.id,
              title: directTask.title,
              number: directTask.number,
              status: directTask.status,
              createdAt: directTask.createdAt,
              userId: directTask.assigneeId ?? directTask.userId,
              userName: directTask.assigneeName,
            });
          }
          for (const result of searchResults) {
            if (result.type !== "task") continue;
            if (result.projectId != null && result.projectId !== resolved.project.id) continue;
            pushTask({
              id: result.id,
              title: result.title,
              number: result.taskNumber,
              status: result.status,
              createdAt: result.createdAt,
              userId: result.userId,
              userName: result.userName,
            });
          }
          return { items: items.slice(0, input.limit), nextCursor: null };
        }

        const clientFiltering = input.state !== "all" || wantedLabels.length > 0;
        const pageLimit = clientFiltering
          ? BOARD_PAGE_LIMIT
          : Math.min(BOARD_PAGE_LIMIT, Math.max(1, input.limit));
        let { page, skip } = parseListCursor(input.cursor);
        const collected: TrackerIssueSummary[] = [];

        for (let scanned = 0; scanned < MAX_LIST_SCAN_PAGES; scanned += 1) {
          const { tasks, pagination } = yield* fetchBoardPageWithRelated({
            projectId: resolved.project.id,
            page,
            limit: pageLimit,
            assigneeId,
          });
          const filtered = tasks
            .map((task) => boardTaskToSummary(task, resolved, origin, columns, membersById))
            .filter(matchesSummary);
          const remaining = input.limit - collected.length;
          const available = filtered.slice(skip);
          if (available.length > remaining) {
            collected.push(...available.slice(0, remaining));
            return { items: collected, nextCursor: `${page}:${skip + remaining}` };
          }
          collected.push(...available);
          if (page >= pagination.totalPages || pagination.totalPages === 0) {
            return { items: collected, nextCursor: null };
          }
          page += 1;
          skip = 0;
          if (collected.length >= input.limit) {
            return { items: collected, nextCursor: String(page) };
          }
        }

        return { items: collected, nextCursor: String(page) };
      }),

      getIssue: Effect.fn("KaneoIssueTracker.getIssue")(function* (input) {
        const { task, resolved } = yield* findTask("getIssue", input, false);
        const [origin, columns, labels, rawComments, activities, members, me] = yield* Effect.all(
          [
            kaneo.origin,
            kaneo.columns(resolved.project.id),
            kaneo.taskLabels(task.id),
            kaneo.getComments(task.id),
            kaneo.getActivity(task.id).pipe(Effect.orElseSucceed(() => [])),
            kaneo.members(resolved.workspace.id).pipe(Effect.orElseSucceed(() => [])),
            kaneo.me().pipe(Effect.orElseSucceed(() => null)),
          ],
          { concurrency: 7 },
        );

        const membersById = new Map(members.map((member) => [member.id, member]));
        const stateEntries = buildStates(columns, task.status);
        const state = resolveState(task.status, columns);

        // Kaneo returns comments oldest-first; T3 Code pages newest-first and loads older pages.
        const allComments = rawComments
          .toReversed()
          .map((comment) => toComment(comment, membersById));
        const firstComments = allComments.slice(0, COMMENTS_PAGE);
        const events = toEvents(activities, columns, membersById);

        const createdActivity = activities.find(
          (activity) => activity.type === "created" || activity.type === "create",
        );
        const authorMember = createdActivity?.userId
          ? membersById.get(createdActivity.userId)
          : undefined;
        const author = authorMember !== undefined ? toActor(authorMember) : null;

        const assigneeId = task.assigneeId ?? task.userId ?? null;
        const assigneeMember = assigneeId === null ? undefined : membersById.get(assigneeId);
        const assignee =
          assigneeId === null
            ? null
            : assigneeMember !== undefined
              ? toActor(assigneeMember)
              : toActor({ id: assigneeId, name: task.assigneeName ?? null });

        const createdAt = iso(task.createdAt);
        const timestamps = [
          createdAt,
          ...allComments.map((comment) => comment.createdAt),
          ...events.map((event) => event.createdAt),
        ];
        const updatedAt = timestamps.reduce((latest, current) =>
          current > latest ? current : latest,
        );
        const closedEvent =
          state.category === "closed"
            ? events
                .filter((event) => event.kind === "closed")
                .toSorted((a, b) => compareDescIso(a.createdAt, b.createdAt))[0]
            : undefined;

        const displayKey = taskKey(resolved.project.slug, task.number, task.id);
        return {
          key: displayKey,
          displayKey,
          title: task.title,
          url: taskUrl(origin, resolved.workspace, resolved.project, task),
          author,
          state,
          createdAt,
          updatedAt,
          closedAt: closedEvent?.createdAt ?? null,
          assignees: assignee === null ? [] : [assignee],
          labels: labels.map(toIssueLabel),
          commentCount: allComments.length,
          body: task.description ?? "",
          viewer: me === null ? null : toActor(me).login,
          viewerPermissions: VIEWER_PERMISSIONS,
          states: stateEntries.map((entry) => entry.state),
          comments: firstComments,
          commentsCursor:
            allComments.length > firstComments.length ? String(firstComments.length) : null,
          events,
          linkedPullRequests: [],
        };
      }),

      getComments: Effect.fn("KaneoIssueTracker.getComments")(function* (input) {
        const { task, resolved } = yield* findTask("getComments", input, false);
        const startAt = /^\d+$/u.test(input.cursor) ? Number(input.cursor) : 0;
        const [rawComments, members] = yield* Effect.all(
          [
            kaneo.getComments(task.id),
            kaneo.members(resolved.workspace.id).pipe(Effect.orElseSucceed(() => [])),
          ],
          { concurrency: 2 },
        );
        const membersById = new Map(members.map((member) => [member.id, member]));
        const allComments = rawComments
          .toReversed()
          .map((comment) => toComment(comment, membersById));
        const slice = allComments.slice(startAt, startAt + COMMENTS_PAGE);
        const read = startAt + slice.length;
        return {
          comments: slice,
          nextCursor: slice.length > 0 && read < allComments.length ? String(read) : null,
        };
      }),

      create: Effect.fn("KaneoIssueTracker.create")(function* (input) {
        const resolved = yield* resolveProject("create", input.scope);
        const [origin, columns, labels, assigneeId] = yield* Effect.all(
          [
            kaneo.origin,
            kaneo.columns(resolved.project.id),
            resolveWorkspaceLabels("create", resolved.workspace.id, input.labels),
            resolveMemberId("create", resolved.workspace.id, input.assignees),
          ],
          { concurrency: 4 },
        );

        const initialColumn = sortColumns(columns).find((column) => !column.isFinal);
        const created = yield* kaneo.createTask(resolved.project.id, {
          title: input.title,
          description: input.body,
          priority: "no-priority",
          status: initialColumn?.slug ?? "planned",
          ...(assigneeId === null ? {} : { userId: assigneeId }),
        });

        if (labels.length > 0) {
          yield* Effect.forEach(labels, (label) => kaneo.attachLabel(label.id, created.id), {
            concurrency: 4,
          });
        }

        const displayKey = taskKey(resolved.project.slug, created.number, created.id);
        return {
          key: displayKey,
          displayKey,
          url: taskUrl(origin, resolved.workspace, resolved.project, created),
        };
      }),

      comment: Effect.fn("KaneoIssueTracker.comment")(function* (input) {
        const { task } = yield* findTask("comment", input, true);
        yield* kaneo.addComment(task.id, input.body);
      }),

      update: Effect.fn("KaneoIssueTracker.update")(function* (input) {
        const { task, resolved } = yield* findTask("update", input, true);
        const [wantedLabels, assignee] = yield* Effect.all(
          [
            input.labels === undefined
              ? Effect.succeed(null)
              : resolveWorkspaceLabels("update", resolved.workspace.id, input.labels),
            input.assignees === undefined
              ? Effect.undefined
              : resolveMemberId("update", resolved.workspace.id, input.assignees),
          ],
          { concurrency: 2 },
        );

        if (input.title !== undefined) {
          yield* kaneo.updateTitle(task.id, input.title);
        }
        if (input.body !== undefined) {
          yield* kaneo.updateDescription(task.id, input.body);
        }
        if (assignee !== undefined) {
          yield* kaneo.updateAssignee(task.id, assignee);
        }
        if (wantedLabels !== null) {
          const current = yield* kaneo.taskLabels(task.id);
          const wantedNames = new Set(wantedLabels.map((label) => label.name.trim().toLowerCase()));
          const currentNames = new Set(current.map((label) => label.name.trim().toLowerCase()));
          const toDetach = current.filter(
            (label) => !wantedNames.has(label.name.trim().toLowerCase()),
          );
          const toAttach = wantedLabels.filter(
            (label) => !currentNames.has(label.name.trim().toLowerCase()),
          );
          if (toDetach.length > 0) {
            yield* Effect.forEach(toDetach, (label) => kaneo.detachLabel(label.id), {
              concurrency: 4,
            });
          }
          if (toAttach.length > 0) {
            yield* Effect.forEach(toAttach, (label) => kaneo.attachLabel(label.id, task.id), {
              concurrency: 4,
            });
          }
        }
      }),

      setState: Effect.fn("KaneoIssueTracker.setState")(function* (input) {
        const { task, resolved } = yield* findTask("setState", input, true);
        const columns = yield* kaneo.columns(resolved.project.id);
        const entries = buildStates(columns, "archived");
        const target = entries.find(
          (entry) => sameText(entry.state.name, input.state) || sameText(entry.slug, input.state),
        );
        if (target === undefined) {
          return yield* KaneoApi.fail(
            "setState",
            "failed",
            `This Kaneo project has no "${input.state}" state.`,
          );
        }
        if (sameText(task.status, target.slug)) return;
        yield* kaneo.updateStatus(task.id, target.slug);
      }),

      listCandidates: Effect.fn("KaneoIssueTracker.listCandidates")(function* (input) {
        const resolved = yield* resolveProject("listCandidates", input.scope);
        const [labels, members] = yield* Effect.all(
          [
            input.query === undefined
              ? kaneo.workspaceLabels(resolved.workspace.id)
              : Effect.succeed<ReadonlyArray<KaneoApi.KaneoLabel>>([]),
            kaneo.members(resolved.workspace.id),
          ],
          { concurrency: 2 },
        );
        const query = input.query?.trim().toLowerCase();
        const matchingMembers =
          query === undefined || query.length === 0
            ? members
            : members.filter(
                (member) =>
                  member.name?.toLowerCase().includes(query) ||
                  member.email?.toLowerCase().includes(query) ||
                  member.id.toLowerCase().includes(query),
              );
        return {
          labels: workspaceReusableLabels(labels).map((label) => ({
            ...toIssueLabel(label),
            description: null,
          })),
          assignees: matchingMembers.map((member) => ({ ...toActor(member), id: member.id })),
          truncated: false,
        };
      }),
    };

    return api;
  },
);

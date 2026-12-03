/**
 * Kaneo's REST API, authenticated with a Bearer API key saved in Settings and sent to the
 * self-hosted instance saved beside it.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import { isAllowedKaneoUrl, KANEO_KIND } from "../shared/issueUrl.ts";

export const KIND = KANEO_KIND;
const REQUEST_TIMEOUT = "30 seconds";

const UserMe = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  email: Schema.optional(Schema.NullOr(Schema.String)),
  image: Schema.optional(Schema.NullOr(Schema.String)),
});
export type KaneoUser = typeof UserMe.Type;

const Workspace = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  slug: Schema.String,
});
export type KaneoWorkspace = typeof Workspace.Type;

const WorkspaceMember = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  email: Schema.optional(Schema.NullOr(Schema.String)),
  image: Schema.optional(Schema.NullOr(Schema.String)),
  role: Schema.optional(Schema.NullOr(Schema.String)),
});
export type KaneoMember = typeof WorkspaceMember.Type;

const Project = Schema.Struct({
  id: Schema.String,
  workspaceId: Schema.String,
  slug: Schema.String,
  name: Schema.String,
  archivedAt: Schema.optional(Schema.NullOr(Schema.String)),
});
export type KaneoProject = typeof Project.Type;

const Column = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  name: Schema.String,
  slug: Schema.String,
  position: Schema.Number,
  isFinal: Schema.Boolean,
});
export type KaneoColumn = typeof Column.Type;

const Label = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  color: Schema.optional(Schema.NullOr(Schema.String)),
  taskId: Schema.optional(Schema.NullOr(Schema.String)),
  workspaceId: Schema.optional(Schema.NullOr(Schema.String)),
  deletionStartedAt: Schema.optional(Schema.NullOr(Schema.String)),
});
export type KaneoLabel = typeof Label.Type;

const BoardLabel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  color: Schema.optional(Schema.NullOr(Schema.String)),
});

const BoardTask = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  number: Schema.optional(Schema.NullOr(Schema.Number)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.String,
  priority: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.String,
  userId: Schema.optional(Schema.NullOr(Schema.String)),
  assigneeName: Schema.optional(Schema.NullOr(Schema.String)),
  assigneeId: Schema.optional(Schema.NullOr(Schema.String)),
  assigneeImage: Schema.optional(Schema.NullOr(Schema.String)),
  projectId: Schema.String,
  labels: Schema.optional(Schema.Array(BoardLabel)),
});
export type KaneoBoardTask = typeof BoardTask.Type;

const BoardColumn = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  name: Schema.String,
  isFinal: Schema.Boolean,
  position: Schema.optional(Schema.Number),
  tasks: Schema.Array(BoardTask),
});

const BoardResponse = Schema.Struct({
  data: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    slug: Schema.String,
    workspaceId: Schema.String,
    columns: Schema.Array(BoardColumn),
    plannedTasks: Schema.Array(BoardTask),
    archivedTasks: Schema.Array(BoardTask),
  }),
  pagination: Schema.Struct({
    total: Schema.Number,
    page: Schema.Number,
    pageSize: Schema.Number,
    totalPages: Schema.Number,
    relatedPage: Schema.optional(Schema.Number),
    relatedTotalPages: Schema.optional(Schema.Number),
  }),
});
export type KaneoBoardResponse = typeof BoardResponse.Type;

const TaskDetail = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  number: Schema.optional(Schema.NullOr(Schema.Number)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.String,
  priority: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.String,
  userId: Schema.optional(Schema.NullOr(Schema.String)),
  assigneeName: Schema.optional(Schema.NullOr(Schema.String)),
  assigneeId: Schema.optional(Schema.NullOr(Schema.String)),
  projectId: Schema.String,
  workspaceId: Schema.optional(Schema.NullOr(Schema.String)),
});
export type KaneoTaskDetail = typeof TaskDetail.Type;

const Comment = Schema.Struct({
  id: Schema.String,
  taskId: Schema.String,
  userId: Schema.String,
  content: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.optional(Schema.String),
  user: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        name: Schema.optional(Schema.NullOr(Schema.String)),
        image: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});
export type KaneoComment = typeof Comment.Type;

const Activity = Schema.Struct({
  id: Schema.String,
  taskId: Schema.String,
  type: Schema.String,
  createdAt: Schema.String,
  userId: Schema.optional(Schema.NullOr(Schema.String)),
  content: Schema.optional(Schema.NullOr(Schema.String)),
  eventData: Schema.optional(Schema.Unknown),
  externalUserName: Schema.optional(Schema.NullOr(Schema.String)),
  externalUserAvatar: Schema.optional(Schema.NullOr(Schema.String)),
});
export type KaneoActivity = typeof Activity.Type;

const SearchResultItem = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  title: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  projectId: Schema.optional(Schema.NullOr(Schema.String)),
  projectSlug: Schema.optional(Schema.NullOr(Schema.String)),
  workspaceId: Schema.optional(Schema.NullOr(Schema.String)),
  userId: Schema.optional(Schema.NullOr(Schema.String)),
  userName: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.String,
  taskNumber: Schema.optional(Schema.NullOr(Schema.Number)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
});
export type KaneoSearchResultItem = typeof SearchResultItem.Type;

const SearchResponse = Schema.Struct({
  results: Schema.Array(SearchResultItem),
});

const ErrorBody = Schema.fromJsonString(
  Schema.Struct({
    message: Schema.optional(Schema.NullOr(Schema.String)),
    error: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodeErrorBody = Schema.decodeUnknownOption(ErrorBody);

interface KaneoSite {
  readonly origin: string;
  readonly token: string;
}

export const fail = (
  operation: string,
  reason: IssueTrackerError["reason"],
  detail: string,
  extra: { readonly retryAt?: number | undefined; readonly cause?: unknown } = {},
) =>
  new IssueTrackerError({
    tracker: KIND,
    operation,
    reason,
    detail,
    ...(extra.retryAt === undefined ? {} : { retryAt: extra.retryAt }),
    ...(extra.cause === undefined ? {} : { cause: extra.cause }),
  });

/**
 * Normalizes a Kaneo site (`kaneo.example.com`, `https://kaneo.example.com`, or loopback HTTP)
 * to its origin. Remote hosts require HTTPS so the API key is never sent in cleartext.
 */
export function siteOrigin(site: string): string | null {
  const trimmed = site.trim();
  if (trimmed.length === 0) return null;
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  if (url === null || !isAllowedKaneoUrl(url)) return null;
  return url.origin;
}

const toSite = (operation: string, credential: IssueTrackerCredential) => {
  const origin = siteOrigin(credential.fields["site"] ?? "");
  if (origin === null) {
    return Effect.fail(
      fail(operation, "unauthenticated", "Enter the Kaneo site as kaneo.example.com."),
    );
  }
  return Effect.succeed<KaneoSite>({ origin, token: credential.token });
};

function retryAt(value: string | undefined, now: number): number | undefined {
  const seconds = /^\d+$/u.test(value?.trim() ?? "") ? Number(value) : Number.NaN;
  return Number.isSafeInteger(seconds) ? now + seconds * 1_000 : undefined;
}

type Query = Readonly<Record<string, string | number | undefined>>;

export class KaneoApi extends Context.Service<
  KaneoApi,
  {
    readonly origin: Effect.Effect<string, IssueTrackerError>;
    readonly me: (
      credential?: IssueTrackerCredential,
    ) => Effect.Effect<KaneoUser, IssueTrackerError>;
    readonly workspaces: (
      credential?: IssueTrackerCredential,
    ) => Effect.Effect<ReadonlyArray<KaneoWorkspace>, IssueTrackerError>;
    readonly projects: (
      workspaceId: string,
      credential?: IssueTrackerCredential,
    ) => Effect.Effect<ReadonlyArray<KaneoProject>, IssueTrackerError>;
    readonly members: (
      workspaceId: string,
    ) => Effect.Effect<ReadonlyArray<KaneoMember>, IssueTrackerError>;
    readonly columns: (
      projectId: string,
    ) => Effect.Effect<ReadonlyArray<KaneoColumn>, IssueTrackerError>;
    readonly workspaceLabels: (
      workspaceId: string,
    ) => Effect.Effect<ReadonlyArray<KaneoLabel>, IssueTrackerError>;
    readonly taskLabels: (
      taskId: string,
    ) => Effect.Effect<ReadonlyArray<KaneoLabel>, IssueTrackerError>;
    readonly listTasks: (input: {
      readonly projectId: string;
      readonly page: number;
      readonly limit: number;
      readonly relatedPage?: number | undefined;
      readonly assigneeId?: string | undefined;
      readonly sortBy?: "createdAt" | "position" | "number" | undefined;
      readonly sortOrder?: "asc" | "desc" | undefined;
    }) => Effect.Effect<KaneoBoardResponse, IssueTrackerError>;
    readonly searchTasks: (input: {
      readonly workspaceId: string;
      readonly projectId: string;
      readonly query: string;
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<KaneoSearchResultItem>, IssueTrackerError>;
    readonly getTask: (taskId: string) => Effect.Effect<KaneoTaskDetail, IssueTrackerError>;
    readonly getTaskByTicketId: (input: {
      readonly ticketId: string;
      readonly workspaceId?: string | undefined;
      readonly workspaceSlug?: string | undefined;
      readonly projectId?: string | undefined;
    }) => Effect.Effect<KaneoTaskDetail, IssueTrackerError>;
    readonly getComments: (
      taskId: string,
    ) => Effect.Effect<ReadonlyArray<KaneoComment>, IssueTrackerError>;
    readonly getActivity: (
      taskId: string,
    ) => Effect.Effect<ReadonlyArray<KaneoActivity>, IssueTrackerError>;
    readonly createTask: (
      projectId: string,
      body: {
        readonly title: string;
        readonly description: string;
        readonly priority: "no-priority" | "low" | "medium" | "high" | "urgent";
        readonly status: string;
        readonly userId?: string | undefined;
      },
    ) => Effect.Effect<KaneoTaskDetail, IssueTrackerError>;
    readonly addComment: (
      taskId: string,
      content: string,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly updateTitle: (taskId: string, title: string) => Effect.Effect<void, IssueTrackerError>;
    readonly updateDescription: (
      taskId: string,
      description: string,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly updateStatus: (
      taskId: string,
      status: string,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly updateAssignee: (
      taskId: string,
      userId: string | null,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly attachLabel: (
      workspaceLabelId: string,
      taskId: string,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly detachLabel: (taskLabelId: string) => Effect.Effect<void, IssueTrackerError>;
  }
>()("@t3tools/issue-tracker-kaneo/server/KaneoApi") {}

export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const host = yield* IssueTrackerHost.IssueTrackerHost;

  const storedSite = (operation: string) =>
    host.credentials.get(KIND).pipe(
      Effect.flatMap(
        Effect.fromOption(() =>
          fail(operation, "unauthenticated", "Kaneo is not connected on this server."),
        ),
      ),
      Effect.flatMap((credential) => toSite(operation, credential)),
    );

  const refusal = Effect.fn("KaneoApi.refusal")(function* (
    operation: string,
    response: HttpClientResponse.HttpClientResponse,
  ): Effect.fn.Return<never, IssueTrackerError> {
    const now = yield* Clock.currentTimeMillis;
    const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    const said = Option.match(decodeErrorBody(body), {
      onNone: () => undefined,
      onSome: (error) =>
        [error.message, error.error]
          .find((message) => message != null && message.trim().length > 0)
          ?.trim(),
    });
    if (response.status === 429) {
      return yield* fail(operation, "rate-limited", "Kaneo's rate limit was reached.", {
        retryAt: retryAt(response.headers["retry-after"], now),
      });
    }
    if (response.status === 401) {
      return yield* fail(operation, "unauthenticated", "Kaneo rejected the API key.");
    }
    if (response.status === 404) {
      return yield* fail(operation, "not-found", said ?? "Kaneo has nothing at that address.");
    }
    return yield* fail(
      operation,
      "failed",
      said ??
        (response.status === 403
          ? "This Kaneo account is not allowed to do that."
          : `Kaneo returned HTTP ${response.status}.`),
    );
  });

  const send = Effect.fn("KaneoApi.send")(function* <S extends Schema.Top>(
    operation: string,
    schema: S,
    request: {
      readonly method: "GET" | "POST" | "PUT" | "DELETE";
      readonly path: string;
      readonly query?: Query;
      readonly body?: unknown;
      readonly credential?: IssueTrackerCredential | undefined;
    },
  ): Effect.fn.Return<S["Type"], IssueTrackerError, S["DecodingServices"]> {
    yield* Effect.annotateCurrentSpan({ "kaneo.operation": operation });
    const site =
      request.credential === undefined
        ? yield* storedSite(operation)
        : yield* toSite(operation, request.credential);
    const base = HttpClientRequest.make(request.method)(`${site.origin}/api${request.path}`, {
      urlParams: Object.entries(request.query ?? {}).flatMap(([key, value]) =>
        value === undefined ? [] : [[key, String(value)] as const],
      ),
    }).pipe(HttpClientRequest.acceptJson, HttpClientRequest.bearerToken(site.token));
    const unreachable = (cause: unknown) =>
      fail(operation, "failed", "Kaneo could not be reached.", { cause });
    return yield* Effect.gen(function* () {
      const response = yield* httpClient
        .execute(
          request.body === undefined
            ? base
            : base.pipe(HttpClientRequest.bodyJsonUnsafe(request.body)),
        )
        .pipe(Effect.mapError(unreachable));
      if (response.status < 200 || response.status >= 300) {
        return yield* refusal(operation, response);
      }
      if (response.status === 204) {
        return undefined as S["Type"];
      }
      return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
        Effect.mapError((cause) =>
          fail(operation, "failed", "Kaneo returned an unexpected body.", { cause }),
        ),
      );
    }).pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError((error) => (Cause.isTimeoutError(error) ? unreachable(error) : error)),
    );
  });

  const me: KaneoApi["Service"]["me"] = (credential) =>
    send("me", UserMe, { method: "GET", path: "/user/me", credential });

  const workspaces: KaneoApi["Service"]["workspaces"] = (credential) =>
    send("workspaces", Schema.Array(Workspace), {
      method: "GET",
      path: "/workspace",
      credential,
    });

  const projects: KaneoApi["Service"]["projects"] = (workspaceId, credential) =>
    send("projects", Schema.Array(Project), {
      method: "GET",
      path: "/project",
      query: { workspaceId },
      credential,
    });

  const members: KaneoApi["Service"]["members"] = (workspaceId) =>
    send("members", Schema.Array(WorkspaceMember), {
      method: "GET",
      path: `/workspace/${encodeURIComponent(workspaceId)}/members`,
    });

  const columns: KaneoApi["Service"]["columns"] = (projectId) =>
    send("columns", Schema.Array(Column), {
      method: "GET",
      path: `/column/${encodeURIComponent(projectId)}`,
    });

  const workspaceLabels: KaneoApi["Service"]["workspaceLabels"] = (workspaceId) =>
    send("workspaceLabels", Schema.Array(Label), {
      method: "GET",
      path: `/label/workspace/${encodeURIComponent(workspaceId)}`,
    });

  const taskLabels: KaneoApi["Service"]["taskLabels"] = (taskId) =>
    send("taskLabels", Schema.Array(Label), {
      method: "GET",
      path: `/label/task/${encodeURIComponent(taskId)}`,
    });

  const listTasks: KaneoApi["Service"]["listTasks"] = (input) =>
    send("listTasks", BoardResponse, {
      method: "GET",
      path: `/task/tasks/${encodeURIComponent(input.projectId)}`,
      query: {
        page: input.page,
        limit: input.limit,
        relatedPage: input.relatedPage,
        assigneeId: input.assigneeId,
        sortBy: input.sortBy,
        sortOrder: input.sortOrder,
      },
    });

  const searchTasks: KaneoApi["Service"]["searchTasks"] = (input) =>
    send("searchTasks", SearchResponse, {
      method: "GET",
      path: "/search",
      query: {
        q: input.query,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        type: "tasks",
        limit: input.limit,
      },
    }).pipe(Effect.map((response) => response.results));

  const getTask: KaneoApi["Service"]["getTask"] = (taskId) =>
    send("getTask", TaskDetail, {
      method: "GET",
      path: `/task/${encodeURIComponent(taskId)}`,
    });

  const getTaskByTicketId: KaneoApi["Service"]["getTaskByTicketId"] = (input) =>
    send("getTaskByTicketId", TaskDetail, {
      method: "GET",
      path: `/task/by-ticket-id/${encodeURIComponent(input.ticketId)}`,
      query: {
        workspaceId: input.workspaceId,
        workspaceSlug: input.workspaceSlug,
        projectId: input.projectId,
      },
    });

  const getComments: KaneoApi["Service"]["getComments"] = (taskId) =>
    send("getComments", Schema.Array(Comment), {
      method: "GET",
      path: `/comment/${encodeURIComponent(taskId)}`,
    });

  const getActivity: KaneoApi["Service"]["getActivity"] = (taskId) =>
    send("getActivity", Schema.Array(Activity), {
      method: "GET",
      path: `/activity/${encodeURIComponent(taskId)}`,
    });

  const createTask: KaneoApi["Service"]["createTask"] = (projectId, body) =>
    send("createTask", TaskDetail, {
      method: "POST",
      path: `/task/${encodeURIComponent(projectId)}`,
      body,
    });

  const addComment: KaneoApi["Service"]["addComment"] = (taskId, content) =>
    send("addComment", Schema.Unknown, {
      method: "POST",
      path: `/comment/${encodeURIComponent(taskId)}`,
      body: { content },
    }).pipe(Effect.asVoid);

  const updateTitle: KaneoApi["Service"]["updateTitle"] = (taskId, title) =>
    send("updateTitle", Schema.Unknown, {
      method: "PUT",
      path: `/task/title/${encodeURIComponent(taskId)}`,
      body: { title },
    }).pipe(Effect.asVoid);

  const updateDescription: KaneoApi["Service"]["updateDescription"] = (taskId, description) =>
    send("updateDescription", Schema.Unknown, {
      method: "PUT",
      path: `/task/description/${encodeURIComponent(taskId)}`,
      body: { description },
    }).pipe(Effect.asVoid);

  const updateStatus: KaneoApi["Service"]["updateStatus"] = (taskId, status) =>
    send("updateStatus", Schema.Unknown, {
      method: "PUT",
      path: `/task/status/${encodeURIComponent(taskId)}`,
      body: { status },
    }).pipe(Effect.asVoid);

  const updateAssignee: KaneoApi["Service"]["updateAssignee"] = (taskId, userId) =>
    send("updateAssignee", Schema.Unknown, {
      method: "PUT",
      path: `/task/assignee/${encodeURIComponent(taskId)}`,
      body: { userId },
    }).pipe(Effect.asVoid);

  const attachLabel: KaneoApi["Service"]["attachLabel"] = (workspaceLabelId, taskId) =>
    send("attachLabel", Schema.Unknown, {
      method: "PUT",
      path: `/label/${encodeURIComponent(workspaceLabelId)}/task`,
      body: { taskId },
    }).pipe(Effect.asVoid);

  const detachLabel: KaneoApi["Service"]["detachLabel"] = (taskLabelId) =>
    send("detachLabel", Schema.Unknown, {
      method: "DELETE",
      path: `/label/${encodeURIComponent(taskLabelId)}/task`,
    }).pipe(Effect.asVoid);

  return KaneoApi.of({
    origin: storedSite("origin").pipe(Effect.map((site) => site.origin)),
    me,
    workspaces,
    projects,
    members,
    columns,
    workspaceLabels,
    taskLabels,
    listTasks,
    searchTasks,
    getTask,
    getTaskByTicketId,
    getComments,
    getActivity,
    createTask,
    addComment,
    updateTitle,
    updateDescription,
    updateStatus,
    updateAssignee,
    attachLabel,
    detachLabel,
  });
});

export const layer = Layer.effect(KaneoApi, make);

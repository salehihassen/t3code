import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/http";
import type {
  IssueTrackerCredential,
  StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import { parseKaneoIssueUrl } from "../shared/issueUrl.ts";
import * as KaneoApi from "./KaneoApi.ts";
import * as KaneoIssueTracker from "./KaneoIssueTracker.ts";

const STORED: IssueTrackerCredential = {
  token: "kaneo_tok_test",
  fields: { site: "kaneo.example.com" },
};

const WS_TEAM = { id: "ws_team", name: "Team", slug: "team" };
const WS_MAINT = { id: "ws_maint", name: "Maintenance", slug: "maintenance" };
const PROJ_WORK = {
  id: "proj_work",
  workspaceId: WS_TEAM.id,
  slug: "WORK",
  name: "Work",
  archivedAt: null,
};
const PROJ_ARCHIVED = {
  id: "proj_old",
  workspaceId: WS_TEAM.id,
  slug: "OLD",
  name: "Old",
  archivedAt: "2026-01-01T00:00:00.000Z",
};
const PROJ_HOME = {
  id: "proj_home",
  workspaceId: WS_MAINT.id,
  slug: "HOME",
  name: "Homelab",
  archivedAt: null,
};

const COLUMNS = [
  {
    id: "col_todo",
    projectId: PROJ_WORK.id,
    name: "To Do",
    slug: "to-do",
    position: 0,
    isFinal: false,
  },
  {
    id: "col_prog",
    projectId: PROJ_WORK.id,
    name: "In Progress",
    slug: "in-progress",
    position: 1,
    isFinal: false,
  },
  {
    id: "col_done",
    projectId: PROJ_WORK.id,
    name: "Done",
    slug: "done",
    position: 2,
    isFinal: true,
  },
];

const SALEH = {
  id: "usr_saleh",
  name: "Saleh",
  email: "saleh@example.com",
  image: null,
  role: "owner",
};
const AGENT = {
  id: "usr_agent",
  name: "AI Agent",
  email: "agent@example.com",
  image: null,
  role: "member",
};

const WS_LABELS = [
  {
    id: "lbl_ws_ai",
    name: "area:ai-tools",
    color: "#7c3aed",
    taskId: null,
    workspaceId: WS_TEAM.id,
    deletionStartedAt: null,
  },
  {
    id: "lbl_ws_home",
    name: "area:homelab",
    color: "#2563eb",
    taskId: null,
    workspaceId: WS_TEAM.id,
    deletionStartedAt: null,
  },
  {
    id: "lbl_ws_del",
    name: "deleting",
    color: "#999999",
    taskId: null,
    workspaceId: WS_TEAM.id,
    deletionStartedAt: "2026-06-01T00:00:00.000Z",
  },
  // Task-attached label copies must never be used as workspace label templates or shown as candidates.
  {
    id: "lbl_task_copy_1",
    name: "area:ai-tools",
    color: "#7c3aed",
    taskId: "task_1",
    workspaceId: WS_TEAM.id,
    deletionStartedAt: null,
  },
];

interface Seen {
  readonly method: string;
  readonly origin: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

function fakeKaneo(
  answers: Record<string, (seen: Seen) => unknown>,
  stored: IssueTrackerCredential | null = STORED,
) {
  const requests: Seen[] = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const url = new URL(request.url);
        for (const [key, value] of request.urlParams.params) {
          if (typeof value === "string") url.searchParams.append(key, value);
        }
        const body = request.body;
        const seen: Seen = {
          method: request.method,
          origin: url.origin,
          path: url.pathname,
          query: url.searchParams,
          authorization: request.headers.authorization,
          body: body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(body.body)) : null,
        };
        requests.push(seen);
        const answer = answers[`${seen.method} ${seen.path}`];
        const answered = answer?.(seen);
        const response =
          answered instanceof Response
            ? answered
            : answer === undefined
              ? Response.json(
                  { message: `No answer for ${seen.method} ${seen.path}` },
                  { status: 404 },
                )
              : answered === undefined
                ? new Response(null, { status: 204 })
                : Response.json(answered);
        return HttpClientResponse.fromWeb(request, response);
      }),
    ),
  );
  const host = Layer.succeed(
    IssueTrackerHost.IssueTrackerHost,
    IssueTrackerHost.IssueTrackerHost.of({
      credentials: { get: () => Effect.succeed(Option.fromNullishOr(stored)) },
    }),
  );
  const tracker = KaneoIssueTracker.make.pipe(
    Effect.map(
      (api) =>
        api as StandaloneIssueTrackerApi &
          Required<
            Pick<
              StandaloneIssueTrackerApi,
              "create" | "comment" | "update" | "setState" | "listCandidates"
            >
          >,
    ),
    Effect.provide(KaneoApi.layer.pipe(Layer.provide(Layer.merge(http, host)))),
  );
  return { tracker, requests };
}

const baseDiscovery: Record<string, (seen: Seen) => unknown> = {
  "GET /api/user/me": () => SALEH,
  "GET /api/workspace": () => [WS_TEAM, WS_MAINT],
  "GET /api/project": (seen) =>
    seen.query.get("workspaceId") === WS_TEAM.id ? [PROJ_WORK, PROJ_ARCHIVED] : [PROJ_HOME],
  "GET /api/column/proj_work": () => COLUMNS,
  "GET /api/workspace/ws_team/members": () => [SALEH, AGENT],
  "GET /api/label/workspace/ws_team": () => WS_LABELS,
};

const target = { cwd: "/w/app", host: "kaneo", scope: "team/WORK" };

describe("siteOrigin & parseKaneoIssueUrl", () => {
  it("normalizes HTTPS sites and local loopback HTTP sites", () => {
    expect(KaneoApi.siteOrigin("kaneo.example.com")).toBe("https://kaneo.example.com");
    expect(KaneoApi.siteOrigin("https://kaneo.example.com/api")).toBe("https://kaneo.example.com");
    expect(KaneoApi.siteOrigin("http://localhost:1337/team")).toBe("http://localhost:1337");
    expect(KaneoApi.siteOrigin("http://kaneo.example.com")).toBeNull();
    expect(KaneoApi.siteOrigin("not-a-host")).toBeNull();
  });

  it("parses workspace ticket URLs and dashboard task URLs", () => {
    expect(parseKaneoIssueUrl(new URL("https://kaneo.example.com/team/task/WORK-42"))).toEqual({
      host: "kaneo",
      workspace: "kaneo.example.com",
      scope: "team/WORK",
      key: "WORK-42",
    });
    expect(
      parseKaneoIssueUrl(new URL("https://kaneo.example.com/team/task/WORK-42/fix-sync")),
    ).toEqual({
      host: "kaneo",
      workspace: "kaneo.example.com",
      scope: "team/WORK",
      key: "WORK-42",
    });
    expect(
      parseKaneoIssueUrl(
        new URL("https://kaneo.example.com/dashboard/workspace/ws_1/project/proj_1/task/task_9"),
      ),
    ).toEqual({
      host: "kaneo",
      workspace: "kaneo.example.com",
      scope: "ws_1/proj_1",
      key: "task_9",
    });
    expect(parseKaneoIssueUrl(new URL("https://kaneo.example.com/team/task/2024-7"))).toEqual({
      host: "kaneo",
      workspace: "kaneo.example.com",
      scope: "team/2024",
      key: "2024-7",
    });
    expect(parseKaneoIssueUrl(new URL("https://kaneo.example.com/api/task/WORK-42"))).toBeNull();
    expect(parseKaneoIssueUrl(new URL("http://kaneo.example.com/team/task/WORK-42"))).toBeNull();
  });
});

describe("KaneoIssueTracker", () => {
  it.effect("probes credentials with Bearer auth and omits archived projects", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeKaneo(baseDiscovery, null);
      const api = yield* tracker;
      const probed = yield* api.probeCredential(STORED);
      expect(probed).toEqual({
        account: "Saleh",
        workspace: "kaneo.example.com",
        scopes: [
          { key: "team/WORK", name: "Team / Work" },
          { key: "maintenance/HOME", name: "Maintenance / Homelab" },
        ],
      });
      expect(requests[0]?.authorization).toBe("Bearer kaneo_tok_test");
      expect(requests[0]?.origin).toBe("https://kaneo.example.com");
    }),
  );

  it.effect("maps 401 and 429 responses to structured tracker errors", () =>
    Effect.gen(function* () {
      const unauth = fakeKaneo({
        "GET /api/user/me": () => Response.json({ message: "Unauthorized" }, { status: 401 }),
        "GET /api/workspace": () => Response.json({ message: "Unauthorized" }, { status: 401 }),
      });
      const err401 = yield* (yield* unauth.tracker).probeCredential(STORED).pipe(Effect.flip);
      expect(err401.reason).toBe("unauthenticated");

      const limited = fakeKaneo({
        "GET /api/user/me": () =>
          new Response("Too many requests", { status: 429, headers: { "Retry-After": "12" } }),
      });
      const err429 = yield* (yield* limited.tracker).getViewer(target).pipe(Effect.flip);
      expect(err429.reason).toBe("rate-limited");
      expect(err429.retryAt).toBeTypeOf("number");
    }),
  );

  it.effect(
    "lists tasks with state/label filters, related-page label merges, and lossless cursors",
    () =>
      Effect.gen(function* () {
        const boardPage = (page: number, relatedPage: number) => ({
          data: {
            id: PROJ_WORK.id,
            name: PROJ_WORK.name,
            slug: PROJ_WORK.slug,
            workspaceId: WS_TEAM.id,
            columns: [
              {
                id: "to-do",
                slug: "to-do",
                name: "To Do",
                isFinal: false,
                tasks:
                  page === 1
                    ? [
                        {
                          id: "t3",
                          title: "Third",
                          number: 3,
                          status: "to-do",
                          createdAt: "2026-12-03T10:00:00.000Z",
                          projectId: PROJ_WORK.id,
                          labels:
                            relatedPage === 1
                              ? [{ id: "l1", name: "area:ai-tools", color: "#7c3aed" }]
                              : [{ id: "l2", name: "group:team", color: "#64748b" }],
                        },
                        {
                          id: "t2",
                          title: "Second",
                          number: 2,
                          status: "to-do",
                          createdAt: "2026-12-02T10:00:00.000Z",
                          projectId: PROJ_WORK.id,
                          labels: [{ id: "l3", name: "area:ai-tools", color: "#7c3aed" }],
                        },
                      ]
                    : [],
              },
              {
                id: "done",
                slug: "done",
                name: "Done",
                isFinal: true,
                tasks:
                  page === 1
                    ? [
                        {
                          id: "t1",
                          title: "Done task",
                          number: 1,
                          status: "done",
                          createdAt: "2026-12-01T10:00:00.000Z",
                          projectId: PROJ_WORK.id,
                          labels: [{ id: "l4", name: "area:ai-tools", color: "#7c3aed" }],
                        },
                      ]
                    : [],
              },
            ],
            plannedTasks:
              page === 2
                ? [
                    {
                      id: "t0",
                      title: "Planned backlog",
                      number: 4,
                      status: "planned",
                      createdAt: "2026-12-01T09:00:00.000Z",
                      projectId: PROJ_WORK.id,
                      labels: [{ id: "l5", name: "area:ai-tools", color: "#7c3aed" }],
                    },
                  ]
                : [],
            archivedTasks: [],
          },
          pagination: {
            total: 4,
            page,
            pageSize: 100,
            totalPages: 2,
            relatedPage,
            relatedTotalPages: page === 1 ? 2 : 1,
          },
        });

        const { tracker } = fakeKaneo({
          ...baseDiscovery,
          "GET /api/task/tasks/proj_work": (seen) =>
            boardPage(
              Number(seen.query.get("page") ?? "1"),
              Number(seen.query.get("relatedPage") ?? "1"),
            ),
        });
        const api = yield* tracker;

        const first = yield* api.listIssues({
          ...target,
          involvement: "all",
          state: "open",
          labels: ["area:ai-tools"],
          limit: 1,
          sort: "updated",
        });
        expect(first.items.map((item) => item.key)).toEqual(["WORK-3"]);
        expect(first.items[0]?.labels.map((label) => label.name)).toEqual([
          "area:ai-tools",
          "group:team",
        ]);
        expect(first.nextCursor).toBe("1:1");

        const second = yield* api.listIssues({
          ...target,
          involvement: "all",
          state: "open",
          labels: ["area:ai-tools"],
          limit: 5,
          sort: "updated",
          cursor: first.nextCursor ?? undefined,
        });
        expect(second.items.map((item) => item.key)).toEqual(["WORK-2", "WORK-4"]);
        expect(second.items[1]?.state).toEqual({ category: "open", name: "Planned" });
        expect(second.nextCursor).toBeNull();
      }),
  );

  it.effect("searches tasks and includes exact ticket-id matches with workspace labels", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeKaneo({
        ...baseDiscovery,
        "GET /api/task/by-ticket-id/WORK-243": () => ({
          id: "task_1",
          title: "Direct ticket match",
          number: 243,
          status: "to-do",
          createdAt: "2026-12-02T10:00:00.000Z",
          projectId: PROJ_WORK.id,
          workspaceId: WS_TEAM.id,
        }),
        "GET /api/search": () => ({ results: [] }),
      });
      const api = yield* tracker;
      const page = yield* api.listIssues({
        ...target,
        involvement: "all",
        state: "open",
        query: "WORK-243",
        labels: ["area:ai-tools"],
        limit: 100,
        sort: "updated",
      });
      expect(page.items.map((item) => item.key)).toEqual(["WORK-243"]);
      expect(page.items[0]?.labels.map((label) => label.name)).toEqual(["area:ai-tools"]);
      expect(requests.find((req) => req.path === "/api/search")?.query.get("limit")).toBe("50");
    }),
  );

  it.effect("caches the workspace/project catalog across reads and reloads on refresh", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeKaneo({
        ...baseDiscovery,
        "GET /api/search": () => ({ results: [] }),
      });
      const api = yield* tracker;
      yield* api.listCandidates(target);
      yield* api.listCandidates(target);
      expect(requests.filter((req) => req.path === "/api/workspace")).toHaveLength(1);

      yield* api.listIssues({
        ...target,
        involvement: "all",
        state: "open",
        query: "test",
        limit: 10,
        sort: "updated",
        refresh: true,
      });
      expect(requests.filter((req) => req.path === "/api/workspace")).toHaveLength(2);
    }),
  );

  it.effect(
    "reads issue detail with author, newest-first comments, and mapped activity events",
    () =>
      Effect.gen(function* () {
        const comments = Array.from({ length: 52 }, (_, index) => ({
          id: `c_${index + 1}`,
          taskId: "task_1",
          userId: SALEH.id,
          content: `Comment ${index + 1}`,
          createdAt: `2026-12-01T10:${String(index).padStart(2, "0")}:00.000Z`,
          user: { name: SALEH.name, image: null },
        }));
        const { tracker } = fakeKaneo({
          ...baseDiscovery,
          "GET /api/task/by-ticket-id/WORK-16": () => ({
            id: "task_1",
            title: "Wire Kaneo",
            number: 16,
            description: "Details here",
            status: "in-progress",
            createdAt: "2026-12-01T09:00:00.000Z",
            userId: AGENT.id,
            assigneeId: AGENT.id,
            assigneeName: AGENT.name,
            projectId: PROJ_WORK.id,
            workspaceId: WS_TEAM.id,
          }),
          "GET /api/label/task/task_1": () => [
            { id: "lbl_task_1", name: "area:ai-tools", color: "#7c3aed", taskId: "task_1" },
          ],
          "GET /api/comment/task_1": () => comments,
          "GET /api/activity/task_1": () => [
            {
              id: "act_1",
              taskId: "task_1",
              type: "created",
              createdAt: "2026-12-01T09:00:00.000Z",
              userId: SALEH.id,
              eventData: {},
            },
            {
              id: "act_2",
              taskId: "task_1",
              type: "status_changed",
              createdAt: "2026-12-01T09:30:00.000Z",
              userId: SALEH.id,
              eventData: { oldStatus: "to-do", newStatus: "done" },
            },
            {
              id: "act_3",
              taskId: "task_1",
              type: "status_changed",
              createdAt: "2026-12-01T09:45:00.000Z",
              userId: AGENT.id,
              eventData: { oldStatus: "done", newStatus: "in-progress" },
            },
          ],
        });
        const api = yield* tracker;
        const detail = yield* api.getIssue({ ...target, key: "WORK-16" });

        expect(detail.displayKey).toBe("WORK-16");
        expect(detail.url).toBe("https://kaneo.example.com/team/task/WORK-16");
        expect(detail.author?.login).toBe("Saleh");
        expect(detail.assignees.map((actor) => actor.login)).toEqual(["AI Agent"]);
        expect(detail.states.map((state) => state.name)).toEqual([
          "Planned",
          "To Do",
          "In Progress",
          "Done",
        ]);
        expect(detail.comments).toHaveLength(50);
        expect(detail.comments[0]?.body).toBe("Comment 52");
        expect(detail.commentsCursor).toBe("50");
        expect(detail.events.map((event) => [event.kind, event.detail])).toEqual([
          ["closed", "Done"],
          ["reopened", "In Progress"],
        ]);

        const older = yield* api.getComments({ ...target, key: "WORK-16", cursor: "50" });
        expect(older.comments.map((comment) => comment.body)).toEqual(["Comment 2", "Comment 1"]);
        expect(older.nextCursor).toBeNull();
      }),
  );

  it.effect("creates a task and attaches only workspace-level label ids", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeKaneo({
        ...baseDiscovery,
        "POST /api/task/proj_work": () => ({
          id: "task_new",
          title: "New ticket",
          number: 99,
          description: "Body",
          status: "to-do",
          createdAt: "2026-12-02T12:00:00.000Z",
          projectId: PROJ_WORK.id,
          workspaceId: WS_TEAM.id,
        }),
        "PUT /api/label/lbl_ws_ai/task": () => ({ id: "lbl_attached", name: "area:ai-tools" }),
      });
      const api = yield* tracker;
      const created = yield* api.create({
        ...target,
        title: "New ticket",
        body: "Body",
        labels: ["area:ai-tools"],
        assignees: ["AI Agent"],
      });
      expect(created).toEqual({
        key: "WORK-99",
        displayKey: "WORK-99",
        url: "https://kaneo.example.com/team/task/WORK-99",
      });
      const createReq = requests.find((req) => req.path === "/api/task/proj_work");
      expect(createReq?.body).toEqual({
        title: "New ticket",
        description: "Body",
        priority: "no-priority",
        status: "to-do",
        userId: AGENT.id,
      });
      const labelReq = requests.find(
        (req) => req.method === "PUT" && req.path.startsWith("/api/label/"),
      );
      expect(labelReq?.path).toBe("/api/label/lbl_ws_ai/task");
      expect(labelReq?.body).toEqual({ taskId: "task_new" });
    }),
  );

  it.effect(
    "updates fields narrowly, diffs labels using task-label ids for detach, and changes state",
    () =>
      Effect.gen(function* () {
        const { tracker, requests } = fakeKaneo({
          ...baseDiscovery,
          "GET /api/task/by-ticket-id/WORK-16": () => ({
            id: "task_1",
            title: "Old",
            number: 16,
            status: "to-do",
            createdAt: "2026-12-01T09:00:00.000Z",
            projectId: PROJ_WORK.id,
            workspaceId: WS_TEAM.id,
          }),
          "GET /api/label/task/task_1": () => [
            { id: "lbl_task_copy_1", name: "area:ai-tools", color: "#7c3aed", taskId: "task_1" },
          ],
          "PUT /api/task/title/task_1": () => ({ ok: true }),
          "PUT /api/task/description/task_1": () => ({ ok: true }),
          "PUT /api/task/assignee/task_1": () => ({ ok: true }),
          "DELETE /api/label/lbl_task_copy_1/task": () => ({ ok: true }),
          "PUT /api/label/lbl_ws_home/task": () => ({ ok: true }),
          "PUT /api/task/status/task_1": () => ({ ok: true }),
          "POST /api/comment/task_1": () => ({ id: "cmt_new" }),
        });
        const api = yield* tracker;

        yield* api.update({
          ...target,
          key: "WORK-16",
          title: "Renamed",
          body: "Updated body",
          assignees: [],
          labels: ["area:homelab"],
        });
        yield* api.setState({ ...target, key: "WORK-16", state: "Done" });
        yield* api.comment({ ...target, key: "WORK-16", body: "Shipped!" });

        expect(requests.find((req) => req.path === "/api/task/title/task_1")?.body).toEqual({
          title: "Renamed",
        });
        expect(requests.find((req) => req.path === "/api/task/description/task_1")?.body).toEqual({
          description: "Updated body",
        });
        expect(requests.find((req) => req.path === "/api/task/assignee/task_1")?.body).toEqual({
          userId: null,
        });
        expect(
          requests.some(
            (req) => req.method === "DELETE" && req.path === "/api/label/lbl_task_copy_1/task",
          ),
        ).toBe(true);
        expect(
          requests.some(
            (req) => req.method === "PUT" && req.path === "/api/label/lbl_ws_home/task",
          ),
        ).toBe(true);
        expect(requests.find((req) => req.path === "/api/task/status/task_1")?.body).toEqual({
          status: "done",
        });
        expect(requests.find((req) => req.path === "/api/comment/task_1")?.body).toEqual({
          content: "Shipped!",
        });
      }),
  );

  it.effect("lists only reusable workspace labels and filters member candidates", () =>
    Effect.gen(function* () {
      const { tracker } = fakeKaneo(baseDiscovery);
      const api = yield* tracker;
      const all = yield* api.listCandidates(target);
      expect(all.labels.map((label) => label.name)).toEqual(["area:ai-tools", "area:homelab"]);
      expect(all.assignees.map((user) => user.login)).toEqual(["Saleh", "AI Agent"]);

      const filtered = yield* api.listCandidates({ ...target, query: "agent" });
      expect(filtered.labels).toEqual([]);
      expect(filtered.assignees.map((user) => user.id)).toEqual([AGENT.id]);
    }),
  );

  it.effect("refuses cross-project writes and invalid states", () =>
    Effect.gen(function* () {
      const { tracker } = fakeKaneo({
        ...baseDiscovery,
        "GET /api/task/by-ticket-id/HOME-5": () => ({
          id: "task_other",
          title: "Other",
          number: 5,
          status: "to-do",
          createdAt: "2026-12-01T09:00:00.000Z",
          projectId: PROJ_HOME.id,
          workspaceId: WS_MAINT.id,
        }),
        "GET /api/task/by-ticket-id/WORK-16": () => ({
          id: "task_1",
          title: "Own",
          number: 16,
          status: "to-do",
          createdAt: "2026-12-01T09:00:00.000Z",
          projectId: PROJ_WORK.id,
          workspaceId: WS_TEAM.id,
        }),
      });
      const api = yield* tracker;

      const crossProject = yield* api
        .comment({ ...target, key: "HOME-5", body: "nope" })
        .pipe(Effect.flip);
      expect(crossProject.detail).toContain("does not belong to Kaneo project team/WORK");

      const badState = yield* api
        .setState({ ...target, key: "WORK-16", state: "Nonexistent" })
        .pipe(Effect.flip);
      expect(badState.detail).toContain('no "Nonexistent" state');
    }),
  );
});

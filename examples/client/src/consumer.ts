/** A frontend's use of the Blood API: every field, error and method below is checked. */
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";

import {
  AlarmCaseId,
  type AlarmCase,
  type CaseEvent,
  TenantId,
  Timestamp,
  AlarmCasesApi,
} from "../../server/api.blood";

export interface BoardRow {
  readonly id: AlarmCaseId;
  readonly kind: string;
  readonly priority: number;
  readonly lostEnergy: bigint;
  readonly assignee: string;
  readonly openedAt: Date;
  readonly lastStep: string;
}

const describe = (event: CaseEvent): string =>
  Match.value(event).pipe(
    Match.discriminatorsExhaustive("kind")({
      Opened: () => "opened",
      Assigned: ({ assignee }) => `assigned to ${assignee}`,
      Resolved: ({ cause }) => cause ?? "resolved",
    }),
  );

export const toRow = (row: AlarmCase): BoardRow => {
  const last = row.history.at(-1);

  return {
    id: row.id,
    kind: row.type,
    priority: row.priority,
    lostEnergy: row.lost_energy_kwh,
    assignee: row.assignee ?? "",
    openedAt: new Date(Number(row.opened_at)),
    lastStep: last === undefined ? "" : describe(last),
  };
};

export const connect = (baseUrl: string, tenant: string) => {
  const api = AlarmCasesApi({ baseUrl, headers: { "X-Test-Tenant": tenant } });

  return {
    row: (id: string) =>
      api.get({ id: AlarmCaseId(id) }).pipe(
        Effect.map(toRow),
        Effect.catchTag("NotFound", (error) => Effect.succeed(error.messageKey)),
        Effect.catchTag("Forbidden", (error) => Effect.succeed(error.messageKey)),
      ),
    openCases: api.list({ tenant_id: TenantId(tenant), status: "Open" }),
    assign: (id: AlarmCaseId, assignee: string, at: number) =>
      api.assign({ id, input: { assignee, at: Timestamp(BigInt(at)) } }),
    archive: (id: AlarmCaseId) => api.archive({ id }),
    isReady: api.health().pipe(Effect.map((report) => report.ready)),
  };
};

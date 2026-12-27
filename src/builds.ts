import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import type { BuildApp, Config } from "./config";
import { FULL_SHA, type BuildInput, type BuildMapping, type Product } from "./validation";
import type { buildView } from "./projection";

export type BuildRun = {
  repository: string; repositoryId: string; workflow: string; runId: string;
  dispatchSha: string; variant: BuildApp["workflows"][string];
};

export type Archive = {
  snapshot: BuildInput & BuildRun & { id: string; reservedAt: string; flags: ReturnType<typeof buildView>["flags"] };
  receipt: (Product & { verifiedAt: string }) | null;
};

/** The numbered build must have a unique Apple identity, a matching source and an inspected product. */
export function archiveProblem({ snapshot, receipt }: Archive, mapping: BuildMapping | null | undefined, identities: number) {
  if (identities !== 1 || (mapping && mapping.sha !== snapshot.sha)) return "Ambiguous Apple build";
  if (!mapping) return "Missing source mapping";
  return receipt ? null : "Missing product receipt";
}

/** GitHub signs the caller, ref, event and original run. A rerun keeps its run ID. */
export function workflowAuth(trust: Config["builds"], send: typeof fetch, now: () => number) {
  const issuer = "https://token.actions.githubusercontent.com";
  const keys = createRemoteJWKSet(new URL(issuer + "/.well-known/jwks"), { [customFetch]: send });
  return async (request: Request) => {
    const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
    if (!trust || !token) return null;
    const verified = await jwtVerify(token, keys, {
      issuer, audience: trust.audience, algorithms: ["RS256"], requiredClaims: ["exp", "iat"], currentDate: new Date(now()),
    }).catch(() => null);
    if (!verified) return null;
    const { repository, repository_id, workflow_ref, workflow_sha, ref, sha, run_id, event_name } = verified.payload;
    const app = trust.apps.find(a => a.repository === repository && a.repositoryId === repository_id);
    if (!app || ref !== "refs/heads/" + app.branch || typeof sha !== "string" || !FULL_SHA.test(sha) || workflow_sha !== sha ||
        typeof run_id !== "string" || !/^[1-9]\d*$/.test(run_id) || !Number.isSafeInteger(Number(run_id)) || (event_name !== "workflow_dispatch" && event_name !== "schedule")) return false;
    const workflow = Object.keys(app.workflows).find(file => workflow_ref === `${app.repository}/.github/workflows/${file}@${ref}`);
    if (!workflow) return false;
    const run: BuildRun = { repository: app.repository, repositoryId: app.repositoryId, workflow, runId: run_id, dispatchSha: sha, variant: app.workflows[workflow]! };
    return { app, run };
  };
}

/** Compare canonical input fields only. Server timestamps and the snapshot ID aren't caller inputs. */
export function matches(saved: object, fields: object) {
  return Object.entries(fields).every(([key, value]) => Bun.deepEquals(Reflect.get(saved, key), value));
}

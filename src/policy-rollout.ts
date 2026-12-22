import { requestError } from "./errors.js";
import type { CrabhelmReconciler } from "./reconciler.js";
import type { CrabhelmRegistry } from "./registry.js";
import type { ClawRecord } from "./types.js";

type TargetResult = {
  clawId: string;
  canary: boolean;
  ok: boolean;
  claw?: ClawRecord;
  error?: string;
};

type Rollout = {
  policyId: string;
  version: number;
  clawIds: string[];
  expectedGenerations: Record<string, number>;
  canaryId?: string;
  actor: string;
  surface: "hosted" | "plugin-http" | "operator";
};

export function selectedCanary(value: unknown, clawIds: string[], label = "canaryId"): string | undefined {
  if (value === undefined) {
    if (clawIds.length > 1) throw requestError(`${label} is required when applying a policy to multiple claws`);
    return undefined;
  }
  if (typeof value !== "string" || !value.trim() || !clawIds.includes(value.trim())) {
    throw requestError(`${label} must be one of the selected claws`);
  }
  return value.trim();
}

export async function rollOutPolicy(
  registry: CrabhelmRegistry,
  reconciler: CrabhelmReconciler,
  { policyId, version, clawIds, expectedGenerations, canaryId, actor, surface }: Rollout,
) {
  const results: TargetResult[] = [];
  const remaining = clawIds.filter((id) => id !== canaryId);

  async function apply(ids: string[]) {
    const { updated, unchanged } = await registry.applyPolicy(policyId, version, ids, expectedGenerations, actor);
    const generations = new Map([...updated, ...unchanged].map((claw) => [claw.id, claw.desired.generation]));

    async function reconcile(clawId: string): Promise<TargetResult> {
      const canary = clawId === canaryId;
      try {
        const claw = await reconciler.reconcileOne(clawId);
        // A conflicting write can return an earlier ready observation or a newer desired policy.
        const current = claw.observed.generation === claw.desired.generation &&
          claw.desired.generation === generations.get(clawId);
        const ok = current && (claw.observed.phase === "ready" || claw.observed.phase === "disabled");
        const result = { clawId, ok, claw, canary };
        if (ok) return result;
        const reason = current ? claw.observed.message : "policy generation changed or has not been observed";
        if (surface === "hosted") return { ...result, error: reason };
        return { ...result, error: surface === "plugin-http" ? "policy did not converge" : `policy did not converge: ${reason}` };
      } catch (error) {
        if (surface === "hosted") throw error;
        const message = surface === "plugin-http" ? "policy reconciliation failed"
          : error instanceof Error ? error.message : String(error);
        return { clawId, ok: false, error: message, canary };
      }
    }

    // The hosted control plane reconciles serially inside its coordinator.
    if (surface === "hosted") {
      for (const id of ids) results.push(await reconcile(id));
    } else {
      results.push(...await mapConcurrent(ids, reconcile));
    }
  }

  if (canaryId) await apply([canaryId]);
  const aborted = Boolean(canaryId && !results[0].ok);
  if (!aborted && remaining.length) await apply(remaining);
  const outcome = { policyId, version, canaryId, aborted, ...(aborted ? { remainingNotApplied: remaining } : {}) };
  if (aborted && surface !== "hosted") return { ...outcome, results };
  const succeeded = results.filter((result) => result.ok).length;
  return { ...outcome, requested: results.length, succeeded, failed: results.length - succeeded, results };
}

export async function mapConcurrent<T, R>(items: T[], operation: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(3, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await operation(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

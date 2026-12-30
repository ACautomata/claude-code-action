import { mergeInstanceLists } from "./diff";
import { normalizePath, normalizeRootCause } from "./fingerprint";
import { instancesForInlineComment } from "./formatter";
import type { ReduceWork } from "./reducer";
import type { Finding, InstanceRef } from "./types";

export const MAX_AGGREGATED_INSTANCES = 20;

export function rootCauseAggregationKey(
  finding: Pick<Finding, "category" | "rootCauseClass">,
): string | null {
  const rootCause = normalizeRootCause(finding.rootCauseClass ?? "");
  if (!rootCause) return null;
  return `${finding.category}\0${rootCause}`;
}

export function compareFindingsForAggregation(a: Finding, b: Finding): number {
  return (
    normalizePath(a.file).localeCompare(normalizePath(b.file)) ||
    a.lineStart - b.lineStart ||
    a.lineEnd - b.lineEnd ||
    a.fingerprint.localeCompare(b.fingerprint)
  );
}

function anchorInstance(finding: Finding): InstanceRef {
  return {
    file: normalizePath(finding.file),
    lineStart: finding.lineStart,
    lineEnd: finding.lineEnd,
  };
}

function normalizedInstancesFor(
  finding: Finding,
  existingInstances: InstanceRef[] | undefined,
): InstanceRef[] {
  return instancesForInlineComment(
    finding,
    mergeInstanceLists(finding.allInstances, existingInstances),
  );
}

/**
 * Stage 6: normalize all_instances and merge findings that share the same
 * (category, root_cause_class) into one primary comment with instances.
 * Secondary findings stay in the ledger as deferred records so they retain
 * their fingerprints for repeat suppression in later rounds.
 */
export function aggregateSameClassInstancesStage(work: ReduceWork): ReduceWork {
  const ledgerByFingerprint = new Map(
    work.ledger.findings.map((finding) => [finding.fingerprint, finding]),
  );

  for (const finding of work.newFindings) {
    const ledgerFinding = ledgerByFingerprint.get(finding.fingerprint);
    const normalized = normalizedInstancesFor(
      finding,
      ledgerFinding?.instances,
    );
    finding.allInstances = normalized;
    if (ledgerFinding) {
      if (normalized.length > 0) {
        ledgerFinding.instances = normalized;
      } else {
        delete ledgerFinding.instances;
      }
    }
  }

  const groups = new Map<string, Finding[]>();
  for (const finding of work.newFindings) {
    if (finding.severity !== "Important") continue;
    const ledgerFinding = ledgerByFingerprint.get(finding.fingerprint);
    if (!ledgerFinding || ledgerFinding.status !== "open") continue;
    const key = rootCauseAggregationKey(finding);
    if (key === null) continue;
    const group = groups.get(key);
    if (group) {
      group.push(finding);
    } else {
      groups.set(key, [finding]);
    }
  }

  const droppedFingerprints = new Set<string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort(compareFindingsForAggregation);
    const primary = sorted[0]!;
    const secondaries = sorted.slice(1);

    const rawInstances = mergeInstanceLists(
      primary.allInstances,
      ...secondaries.map((finding) => [
        ...finding.allInstances,
        anchorInstance(finding),
      ]),
    );
    const merged = instancesForInlineComment(primary, rawInstances);
    primary.allInstances = merged;
    const primaryLedger = ledgerByFingerprint.get(primary.fingerprint);
    if (primaryLedger) {
      if (merged.length > 0) {
        primaryLedger.instances = merged.slice(0, MAX_AGGREGATED_INSTANCES);
      } else {
        delete primaryLedger.instances;
      }
    }

    for (const secondary of secondaries) {
      droppedFingerprints.add(secondary.fingerprint);
      const secondaryLedger = ledgerByFingerprint.get(secondary.fingerprint);
      if (secondaryLedger) {
        secondaryLedger.status = "deferred";
      }
    }
  }

  if (droppedFingerprints.size > 0) {
    work.newFindings = work.newFindings.filter(
      (finding) => !droppedFingerprints.has(finding.fingerprint),
    );
  }
  return work;
}

export const aggregateSameClassInstances = aggregateSameClassInstancesStage;

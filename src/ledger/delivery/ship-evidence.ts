import { advancementWitness } from "../advancement-facts/history";
import type { EvidenceAdvancement } from "../advancement-facts/projection";
import type { EvidenceSourceRecord } from "../readiness/evidence-sources";
import type { BoundReviewWaiver } from "../review-facts/risk-waivers-read";

export interface DeliveryEvidence {
  evidenceAdvancements: EvidenceAdvancement[];
  evidenceSources: EvidenceSourceRecord[];
  reviewWaivers: BoundReviewWaiver[];
}

/** Project the readiness witnesses at the time of a delivery result or persisted event. */
export function disclosedEvidence(records?: DeliveryEvidence, persist = false) {
  return {
    ...(records && (persist || records.reviewWaivers.length) && { review_waivers: records.reviewWaivers }),
    ...(records?.evidenceAdvancements.length && {
      evidence_advancements: records.evidenceAdvancements.map(advancementWitness),
    }),
    ...(records &&
      (persist || records.evidenceSources.length) && { evidence_sources: records.evidenceSources }),
  };
}

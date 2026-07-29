import type { SessionAuthContext } from "#channel/types.js";
import { buildCallbackContext } from "#context/build-callback-context.js";
import {
  buildApprovalResponseAuth,
  handleApprovalResponseAuthorizationError,
} from "#execution/tool-auth.js";
import {
  cancelApprovalRequest,
  createApprovalCandidate,
  expireApprovalCandidates,
  finishApprovalCandidate,
  getActiveApprovalCandidate,
  getApprovalAuditState,
  markApprovalCandidateAuthorizationRequired,
  settleAllowedCandidate,
  type ActiveApprovalCandidate,
} from "#harness/approval-candidates.js";
import {
  getAuthorizationResult,
  isAuthorizationSignal,
  type AuthorizationChallenge,
} from "#harness/authorization.js";
import { isApprovalRequest } from "#harness/input-request-class.js";
import {
  getPendingInputBatch,
  getResponseAuthRequiredRequestIds,
} from "#harness/input-requests.js";
import type { HarnessSession, HarnessToolMap, StepInput } from "#harness/types.js";
import type { InputRequest } from "#runtime/input/types.js";

const APPROVAL_AUTHORIZER_TIMEOUT_MS = 10_000;
const APPROVAL_CANDIDATE_TTL_MS = 10 * 60_000;

export type ApprovalDeliveryOutcome =
  | {
      readonly candidateId?: string;
      readonly kind:
        | "created"
        | "approved"
        | "cancelled"
        | "rejected"
        | "failed"
        | "duplicate"
        | "stale";
      readonly requestId: string;
      readonly safeReason?: string;
    }
  | {
      readonly candidateId: string;
      readonly kind: "authorization-required";
      readonly requestId: string;
    };

export interface ApprovalDeliveryResult {
  readonly challenges: readonly AuthorizationChallenge[];
  readonly kind:
    | "continue"
    | "continue-coordination"
    | "authorization-required"
    | "rejected"
    | "failed"
    | "duplicate"
    | "stale";
  readonly outcomes: readonly ApprovalDeliveryOutcome[];
  readonly session: HarnessSession;
  readonly stepInput?: StepInput;
}

/** Coordinates every approval response and resumed authorization callback in one delivery. */
export async function authorizePendingApprovalResponse(input: {
  readonly now?: number;
  readonly runtimeRevision?: string;
  readonly session: HarnessSession;
  readonly stepInput?: StepInput;
  readonly tools: HarnessToolMap;
}): Promise<ApprovalDeliveryResult> {
  const now = input.now ?? Date.now();
  let session: HarnessSession = {
    ...input.session,
    state: expireApprovalCandidates({ now, state: input.session.state }),
  };
  const batch = getPendingInputBatch(session.state);
  if (batch === undefined) return result(session, input.stepInput, [], []);

  const required = getResponseAuthRequiredRequestIds(session.state);
  const requests = new Map(batch.requests.map((request) => [request.requestId, request]));
  const outcomes: ApprovalDeliveryOutcome[] = [];
  const challenges: AuthorizationChallenge[] = [];
  const consumed = new Set<string>();
  const candidatesAtStart = getApprovalAuditState(session.state).activeCandidates;

  // Candidate creation commits in an earlier coordinator pass. Pending
  // candidates can therefore run long-lived policy checks without risking
  // loss of the responder binding if the step is interrupted.
  for (const candidate of candidatesAtStart) {
    if (candidate.status !== "pending") continue;
    const request = requests.get(candidate.requestId);
    if (request === undefined) continue;
    const processed = await authorizeCandidate({
      candidateId: candidate.candidateId,
      now,
      request,
      responder: candidate.responder,
      session,
      tools: input.tools,
    });
    session = processed.session;
    outcomes.push(processed.outcome);
    challenges.push(...processed.challenges);
  }

  // Callback correlation is exclusively candidate-id based. The durable
  // candidate supplies both the request and responder identity.
  for (const candidate of candidatesAtStart) {
    if (candidate.status !== "authorization-required") continue;
    const hasCallback = candidate.authorizationNames?.some(
      (name) => getAuthorizationResult(name) !== undefined,
    );
    if (!hasCallback) {
      challenges.push(...(candidate.authorizationChallenges ?? []));
      continue;
    }
    const request = requests.get(candidate.requestId);
    if (request === undefined) continue;
    const processed = await authorizeCandidate({
      candidateId: candidate.candidateId,
      now,
      request,
      responder: candidate.responder,
      session,
      tools: input.tools,
    });
    session = processed.session;
    outcomes.push(processed.outcome);
    challenges.push(...processed.challenges);
  }

  for (const response of input.stepInput?.inputResponses ?? []) {
    const request = requests.get(response.requestId);
    if (request === undefined || !isApprovalRequest(request) || !required.has(response.requestId)) {
      continue;
    }
    consumed.add(response.requestId);

    if (response.optionId === "cancel") {
      const responder = buildCallbackContext().session.auth.current;
      if (responder === null) {
        outcomes.push({
          kind: "rejected",
          requestId: response.requestId,
          safeReason: "An authenticated responder is required.",
        });
        continue;
      }
      const settled = cancelApprovalRequest({
        actor: responder,
        requestId: response.requestId,
        settledAt: now,
        state: session.state,
      });
      session = { ...session, state: settled.state };
      outcomes.push({
        kind: settled.result.kind === "settled" ? "cancelled" : "stale",
        requestId: response.requestId,
      });
      continue;
    }

    if (response.optionId !== "approve") continue;
    const responder = buildCallbackContext().session.auth.current;
    if (responder === null) {
      outcomes.push({
        kind: "rejected",
        requestId: response.requestId,
        safeReason: "An authenticated responder is required.",
      });
      continue;
    }

    const created = createApprovalCandidate({
      candidateIdPrefix: approvalCandidateIdPrefix(request.requestId, responder),
      createdAt: now,
      expiresAt: now + APPROVAL_CANDIDATE_TTL_MS,
      requestId: request.requestId,
      responder,
      runtimeRevision: input.runtimeRevision,
      state: session.state,
    });
    session = { ...session, state: created.state };
    if (created.result.kind !== "created") {
      outcomes.push({
        candidateId:
          created.result.kind === "duplicate" ? created.result.candidate.candidateId : undefined,
        kind: created.result.kind,
        requestId: request.requestId,
      });
      continue;
    }

    outcomes.push({
      candidateId: created.result.candidate.candidateId,
      kind: "created",
      requestId: request.requestId,
    });
  }

  const stepInput = removeConsumedResponses(input.stepInput, consumed, outcomes);
  const coordinated = result(session, stepInput, outcomes, challenges);
  const committedTransition = outcomes.some((outcome) =>
    [
      "created",
      "approved",
      "cancelled",
      "rejected",
      "failed",
      "stale",
      "authorization-required",
    ].includes(outcome.kind),
  );
  return committedTransition
    ? { ...coordinated, challenges: [], kind: "continue-coordination" }
    : coordinated;
}

async function authorizeCandidate(input: {
  readonly candidateId: string;
  readonly now: number;
  readonly request: InputRequest;
  readonly responder: ActiveApprovalCandidate["responder"];
  readonly session: HarnessSession;
  readonly tools: HarnessToolMap;
}): Promise<{
  readonly challenges: readonly AuthorizationChallenge[];
  readonly outcome: ApprovalDeliveryOutcome;
  readonly session: HarnessSession;
}> {
  // Expiry is checked again immediately before callback/policy execution.
  let session = {
    ...input.session,
    state: expireApprovalCandidates({ now: input.now, state: input.session.state }),
  };
  if (getActiveApprovalCandidate(session.state, input.candidateId) === undefined) {
    return {
      challenges: [],
      outcome: {
        candidateId: input.candidateId,
        kind: "stale",
        requestId: input.request.requestId,
      },
      session,
    };
  }

  const approval = input.tools.get(input.request.action.toolName)?.approval;
  const authorizer =
    approval !== undefined && typeof approval !== "function"
      ? approval.authorizeResponse
      : undefined;
  if (authorizer === undefined) {
    return failCandidate({
      ...input,
      safeReason: "Approval authorization is temporarily unavailable. Please try again.",
      session,
    });
  }

  try {
    const context = buildCallbackContext();
    const outcome = await withAuthorizerTimeout(
      authorizer({
        auth: buildApprovalResponseAuth({
          responder: input.responder,
          scope: input.candidateId,
        }),
        request: {
          callId: input.request.action.callId,
          requestId: input.request.requestId,
          toolInput: input.request.action.input,
          toolName: input.request.action.toolName,
        },
        responder: input.responder,
        session: {
          id: context.session.id,
          initiator: context.session.auth.initiator,
          parent: context.session.parent,
          turn: context.session.turn,
        },
      }),
    );
    if (outcome !== "allowed") {
      session = {
        ...session,
        state: finishApprovalCandidate({
          candidateId: input.candidateId,
          completedAt: input.now,
          safeReason: outcome.safeReason,
          state: session.state,
          status: "rejected",
        }),
      };
      return {
        challenges: [],
        outcome: {
          candidateId: input.candidateId,
          kind: "rejected",
          requestId: input.request.requestId,
          safeReason: outcome.safeReason,
        },
        session,
      };
    }

    const settled = settleAllowedCandidate({
      candidateId: input.candidateId,
      settledAt: input.now,
      state: session.state,
    });
    return {
      challenges: [],
      outcome: {
        candidateId: input.candidateId,
        kind: settled.result.kind === "settled" ? "approved" : "stale",
        requestId: input.request.requestId,
      },
      session: { ...session, state: settled.state },
    };
  } catch (error) {
    const authorization = await handleApprovalResponseAuthorizationError(error).catch(
      () => undefined,
    );
    if (isAuthorizationSignal(authorization)) {
      const providerExpiresAt = authorization.challenges
        .map((entry) => Date.parse(entry.challenge.expiresAt ?? ""))
        .filter(Number.isFinite)
        .sort((a, b) => a - b)[0];
      session = {
        ...session,
        state: markApprovalCandidateAuthorizationRequired({
          authorizationChallenges: authorization.challenges.map((challenge) => ({
            ...challenge,
            candidateId: input.candidateId,
          })),
          authorizationNames: authorization.challenges.map((challenge) => challenge.name),
          candidateId: input.candidateId,
          expiresAt: providerExpiresAt,
          provider: authorization.challenges[0]?.challenge.displayName,
          state: session.state,
        }),
      };
      return {
        challenges: authorization.challenges.map((challenge) => ({
          ...challenge,
          candidateId: input.candidateId,
        })),
        outcome: {
          candidateId: input.candidateId,
          kind: "authorization-required",
          requestId: input.request.requestId,
        },
        session,
      };
    }
    return failCandidate({ ...input, session });
  }
}

function failCandidate(input: {
  readonly candidateId: string;
  readonly now: number;
  readonly request: InputRequest;
  readonly safeReason?: string;
  readonly session: HarnessSession;
}): {
  readonly challenges: readonly AuthorizationChallenge[];
  readonly outcome: ApprovalDeliveryOutcome;
  readonly session: HarnessSession;
} {
  const safeReason = input.safeReason ?? "We couldn’t verify your approval. Please try again.";
  return {
    challenges: [],
    outcome: {
      candidateId: input.candidateId,
      kind: "failed",
      requestId: input.request.requestId,
      safeReason,
    },
    session: {
      ...input.session,
      state: finishApprovalCandidate({
        candidateId: input.candidateId,
        completedAt: input.now,
        safeReason,
        state: input.session.state,
        status: "failed",
      }),
    },
  };
}

function removeConsumedResponses(
  stepInput: StepInput | undefined,
  consumed: ReadonlySet<string>,
  outcomes: readonly ApprovalDeliveryOutcome[],
): StepInput | undefined {
  if (stepInput?.inputResponses === undefined) return stepInput;
  const terminal = new Set(
    outcomes
      .filter((outcome) => outcome.kind === "approved" || outcome.kind === "cancelled")
      .map((outcome) => outcome.requestId),
  );
  return {
    ...stepInput,
    inputResponses: stepInput.inputResponses.filter(
      (response) => !consumed.has(response.requestId) || terminal.has(response.requestId),
    ),
  };
}

function result(
  session: HarnessSession,
  stepInput: StepInput | undefined,
  outcomes: readonly ApprovalDeliveryOutcome[],
  challenges: readonly AuthorizationChallenge[],
): ApprovalDeliveryResult {
  const adverse = outcomes.find((outcome) =>
    ["rejected", "failed", "duplicate", "stale"].includes(outcome.kind),
  );
  return {
    challenges,
    kind:
      challenges.length > 0
        ? "authorization-required"
        : adverse?.kind === "rejected" ||
            adverse?.kind === "failed" ||
            adverse?.kind === "duplicate" ||
            adverse?.kind === "stale"
          ? adverse.kind
          : "continue",
    outcomes,
    session,
    stepInput,
  };
}

function approvalCandidateIdPrefix(requestId: string, responder: SessionAuthContext): string {
  const principal = [
    responder.authenticator,
    responder.issuer ?? "",
    responder.principalType,
    responder.principalId,
  ].join(":");
  return `${encodeCandidateIdPart(requestId)}.${encodeCandidateIdPart(principal)}`;
}

function encodeCandidateIdPart(value: string): string {
  return Array.from(value, (character) => character.codePointAt(0)!.toString(36)).join("-");
}

async function withAuthorizerTimeout<T>(promise: Promise<T> | T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("Approval response authorizer timed out.")),
          APPROVAL_AUTHORIZER_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

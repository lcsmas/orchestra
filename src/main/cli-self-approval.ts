// #897 / ADR 0016 — no self-approval: the one refusal of an answer-for-the-human call. Owner of contract `c-self-approval`.
/** The host methods that answer a request parked by a session (`orchestra agent permission` / `agent answer`). */
export const SELF_APPROVAL_METHODS: readonly string[] = ['agentSdkPermissionReply', 'agentSdkAnswerableReply'];

/** Non-null reason when the host-resolved caller IS the session whose request is answered; null for a human (no caller) or another agent. */
export function refuseSelfApproval(callerWs: string, targetWs: string): string | null {
  if (!callerWs || callerWs !== targetWs) return null;
  return `self-approval refused: workspace ${targetWs} cannot answer a permission request or question of its own session (ADR 0016)`;
}

/** `now` is the human's alone (#1215, spec #1211: no agent or host prompt may use it). Non-null when an agent asks for it. */
export function refuseAgentReadNow({ callerWs, method }: { callerWs: string; method: string }): string | null {
  if (!callerWs || method !== 'agentSdkSendNow') return null;
  return 'refused: only the human can have a message read at once (Ctrl/Cmd+Enter); an agent message is read after the running tools (`orchestra agent send`)';
}

import { cn } from "@/lib/utils";
import type { AutonomousAgentInstance } from "@/lib/api";

/** "paused" alone does not say the owner did not choose it. */
export function agentStatusLabel(agent: AutonomousAgentInstance): string {
  return agent.status === "paused" && agent.pause_reason === "restart" ? "paused by a restart" : agent.status;
}

/** What the owner must not miss about an agent: whether its stops work, and what went wrong. */
export function AgentWarnings({ agent }: { agent: AutonomousAgentInstance }) {
  const stops = agent.runtime?.stops;
  return (
    <>
      {stops && (
        <p
          className={cn(
            "mt-1.5 text-[11px] font-medium",
            stops.state === "not_armed" ? "text-red-600" : stops.state === "armed" ? "text-emerald-700" : "text-muted-foreground",
          )}
        >
          {stops.headline}
        </p>
      )}
      {agent.runtime?.problems?.map((problem) => (
        <p key={problem} className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">
          {problem}
        </p>
      ))}
    </>
  );
}

/** A standalone viewer has no router, dashboard audit or session actions. */
export default function Link() {
  return null;
}
export function CodecCardAudit() {
  return null;
}
export function AgentChip({
  name,
  prefix = "agent-",
  className,
}: {
  name: string;
  prefix?: string;
  className?: string;
}) {
  return (
    <span className={className}>
      {prefix}
      {name.replace(/^agent-/, "")}
    </span>
  );
}

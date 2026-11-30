import type { StatusBadge } from '../../shared/statuses';

/** The lists a lead is in (Never called, No-shows...), as small colored badges. */
export function StatusChips({ statuses }: { statuses: StatusBadge[] | undefined }) {
  if (!statuses?.length) return null;
  return <>{statuses.map((st) => <span key={st.id} className={`status-chip c-${st.color}`} title="The list this lead is in">{st.name}</span>)}</>;
}

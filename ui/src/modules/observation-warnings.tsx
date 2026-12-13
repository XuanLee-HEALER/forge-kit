/** Display API notices as text with a shared warning treatment. */
export function ObservationWarnings({ warnings }: { warnings: string[] }) {
  return warnings.length ? (
    <ul class="observation-warnings" aria-label="观测提示">
      {warnings.map((warning, index) => (
        <li class="warning-note" key={index}>
          {warning}
        </li>
      ))}
    </ul>
  ) : null;
}

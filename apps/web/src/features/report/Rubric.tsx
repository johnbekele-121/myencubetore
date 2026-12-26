// View-only rubric panel: the five bands of a dimension, the current one marked. Text comes from the bundled rubric contract.
import { rubrics } from "@mye/contracts/rubrics";
import { Badge } from "@mye/ui";

export const hasRubric = (dimensionKey: string): boolean => dimensionKey in rubrics;

/** Band name for a 1..5 band index, if the rubric and band exist. */
export function bandName(dimensionKey: string, band: number | undefined): string | undefined {
  return band === undefined ? undefined : rubrics[dimensionKey]?.bands[band - 1]?.name;
}

export function RubricPanel({ dimensionKey, band, id }: { dimensionKey: string; band?: number | undefined; id: string }) {
  const rubric = rubrics[dimensionKey];
  if (!rubric) return null;
  return (
    <section id={id} className="rp-rubric" aria-label={`Rubric for ${rubric.label}`}>
      <p className="rp-note">{rubric.measures}</p>
      <ol className="rp-bands">
        {rubric.bands.map((b, i) => {
          const current = band === i + 1;
          return (
            <li key={b.name} className="rp-band" data-current={current ? "true" : undefined} aria-current={current ? "true" : undefined}>
              <p className="rp-band-head">
                <span className="rp-band-range">{b.range[0] === b.range[1] ? b.range[0] : `${b.range[0]} to ${b.range[1]}`}</span>
                <b>{b.name}</b>
                {current ? <Badge tone="accent">Current band</Badge> : null}
              </p>
              <p className="rp-band-summary">{b.summary}</p>
              <ul className="rp-criteria">
                {b.criteria.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            </li>
          );
        })}
      </ol>
      {rubric.evidenceHints.length ? (
        <>
          <h4 className="rp-sub">Evidence that helps</h4>
          <ul className="rp-criteria">
            {rubric.evidenceHints.map((h) => (
              <li key={h}>{h}</li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}

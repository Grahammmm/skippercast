// Do Not Track and Global Privacy Control, read in one place for page telemetry (telemetry.ts) and the visitor count (visit.ts).
interface PrivacySignals {doNotTrack?: string | null; globalPrivacyControl?: boolean}

/** True when the browser asks not to be tracked (DNT "1"/"yes") or sends Global Privacy Control. */
export function optedOut(nav: PrivacySignals | undefined, win?: {doNotTrack?: string | null}): boolean {
  const dnt = nav?.doNotTrack ?? win?.doNotTrack;
  return nav?.globalPrivacyControl === true || dnt === '1' || dnt === 'yes';
}

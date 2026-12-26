// Fleet view (FE-53, docs/plans/front-end/design.md § 6 and § 9): the home of
// v1's fleet controls. It takes the brief column's place on the desktop and the
// sheet's on a phone, so the map it drives stays in view.
//
// Public part: one sentence. No boat is named here, no charter report or vessel
// track is drawn for a visitor, and no public page has a list of boats to link to.
//
// Admin part, only once the server admitted the viewer (v1's `fleetAccess`
// through web/map/fleet.ts: /api/session says admin, then the admin-only filters
// probe, a 404 while FLEET_ENABLED or FLEET_MAP_ENABLED is off): v1's filter
// form (dist/index.html `#fleet-filters`), the three activity layers, the
// planning-only checkbox, v1's status line and how the activity is inferred.
// "Apply filters" sets `activityFilters`, which FE-24's layers send to the map
// API with v1's own query builder; "Show on map" also turns the events layer on
// when no activity layer is, as v1's button does.
import {language, t} from '../../i18n.ts';
import {activityAccess} from '../../map/fleet.ts';
import {Admin} from './FleetAdmin.tsx';

export {ACTIVITY_OFF} from './FleetAdmin.tsx';

/** The public part: a sentence that nothing about boats is shown. */
export const Public = () => <p class="app-empty" role="status">{t('fleet.public.none', language.value)}</p>;

/** The Fleet view; `onShowMap` lets the phone lower its sheet after "Show on map". */
export function Fleet({onShowMap}: {onShowMap?: () => void} = {}) {
  return (
    // Not a landmark of its own: the desktop's aside and the phone's sheet are already labelled "Fleet".
    <div class="app-fleet">
      <h1 id="app-fleet-title">{t('shell.view.fleet', language.value)}</h1>
      <Public />
      {activityAccess.value ? <Admin onShowMap={onShowMap} /> : null}
    </div>
  );
}

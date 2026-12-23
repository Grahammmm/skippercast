// Fleet view (FE-53, docs/plans/front-end/design.md § 6 and § 9): the home of
// v1's fleet controls. It takes the brief column's place on the desktop and the
// sheet's on a phone, so the map it drives stays in view.
//
// Public part: the boat directory link while the public port pages answer
// (web/fleet.ts), else one sentence. No boat is named here and no charter
// report or vessel track is drawn for a visitor.
//
// Admin part, only once the server admitted the viewer (v1's `fleetAccess`
// through web/map/fleet.ts: /api/session says admin, then the admin-only filters
// probe, a 404 while FLEET_ENABLED or FLEET_MAP_ENABLED is off): v1's filter
// form (dist/index.html `#fleet-filters`), the three activity layers, the
// planning-only checkbox, v1's status line and how the activity is inferred.
// "Apply filters" sets `activityFilters`, which FE-24's layers send to the map
// API with v1's own query builder; "Show on map" also turns the events layer on
// when no activity layer is, as v1's button does.
import {useEffect, useState} from 'preact/hooks';
import {boatDirectory, directoryHref} from '../../fleet.ts';
import {language, t} from '../../i18n.ts';
import {activityAccess} from '../../map/fleet.ts';
import {savedPortId, type Port} from '../../ports.ts';
import {region} from '../../state.ts';
import {Admin} from './FleetAdmin.tsx';

export {ACTIVITY_OFF} from './FleetAdmin.tsx';

/** The public part: the directory link, or a sentence that nothing about boats is shown. */
export function Public({directory}: {directory: readonly Port[]}) {
  const lang = language.value;
  return directory.length ? (
    <>
      <h2 class="ui-eyebrow">{t('fleet.public.directory', lang)}</h2>
      <ul class="app-fleet-links">{directory.map(p => <li key={p.id}><a href={directoryHref(p)}>{t('fleet.public.boatsOut', lang, {port: p.name})}</a></li>)}</ul>
    </>
  ) : <p class="app-empty" role="status">{t('fleet.public.none', lang)}</p>;
}

/** The Fleet view; `onShowMap` lets the phone lower its sheet after "Show on map". */
export function Fleet({onShowMap}: {onShowMap?: () => void} = {}) {
  const id = region.value;
  const [directory, setDirectory] = useState<{region: string | null; ports: readonly Port[]}>({region: null, ports: []});
  useEffect(() => {
    let live = true;
    void boatDirectory(id, savedPortId()).then(ports => { if (live) setDirectory({region: id, ports}); });
    return () => { live = false; };
  }, [id]);
  return (
    // Not a landmark of its own: the desktop's aside and the phone's sheet are already labelled "Fleet".
    <div class="app-fleet">
      <h1 id="app-fleet-title">{t('shell.view.fleet', language.value)}</h1>
      <Public directory={directory.region === id ? directory.ports : []} />
      {activityAccess.value ? <Admin onShowMap={onShowMap} /> : null}
    </div>
  );
}

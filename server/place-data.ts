// AGE-3645: the place records as one set. catalog/public-places.json holds the first pages; the piers and ramps fact-checked
// later (Duet tasks #582 and #592) are in a file of their own, in the same form. A later note on a pier replaces an earlier one.
import first from '../catalog/public-places.json' with {type: 'json'};
import more from '../catalog/public-places-checked.json' with {type: 'json'};

export default {...first, sources: {...first.sources, ...more.sources}, pages: [...first.pages, ...more.pages],
  notices: [...first.notices, ...more.notices], protected_areas: {...first.protected_areas, ...more.protected_areas}};

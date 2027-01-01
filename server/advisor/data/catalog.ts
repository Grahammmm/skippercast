// SkipperCast data API: the reviewed catalogs (docs/advisor-data-api.md § Catalogs).
// The one place the Friend's brain (answers/, score/, tools/, vision/, intake/,
// links.ts) reads catalog JSON; tests/test_advisor_data_door.mjs keeps it that way.
// Every catalog here is a public repository file; nothing private comes through it.
import homePorts from '../../../catalog/home-ports.json' with {type: 'json'};
import speciesCatalog from '../../../catalog/species.json' with {type: 'json'};
import targets from '../../../catalog/targets.json' with {type: 'json'};
import primaryStrategies from '../../../catalog/primary-strategies.json' with {type: 'json'};
import searchMethods from '../../../catalog/search-methods.json' with {type: 'json'};
import bestBetGrounds from '../../../catalog/advisor/best-bet-grounds.json' with {type: 'json'};
import speciesExtra from '../../../catalog/advisor/species-extra.json' with {type: 'json'};
import lookalikes from '../../../catalog/advisor/lookalikes.json' with {type: 'json'};
import audiencePlaybook from '../../../catalog/advisor/audience-playbook.json' with {type: 'json'};
import speciesDrivers from '../../../catalog/advisor/species-drivers.json' with {type: 'json'};
import portAliases from '../../../catalog/advisor/port-aliases.json' with {type: 'json'};
import speciesSynonyms from '../../../catalog/advisor/species-synonyms.json' with {type: 'json'};
import mpaNotice from '../../../catalog/advisor/mpa-notice.json' with {type: 'json'};
import protectedAreas from '../../../catalog/advisor/protected-areas.json' with {type: 'json'};
import publicPiers from '../../../catalog/advisor/public-piers.json' with {type: 'json'};
import publicGrounds from '../../../catalog/advisor/public-grounds.json' with {type: 'json'};
import datedRules from '../../../catalog/advisor/dated-rules.json' with {type: 'json'};
import protectedSpecies from '../../../catalog/advisor/protected.json' with {type: 'json'};
import speciesKb from '../../../catalog/advisor/species-kb.json' with {type: 'json'};
import launchCatalog from '../../../catalog/launch-points.json' with {type: 'json'};
import portAccessCatalog from '../../../catalog/advisor/port-access.json' with {type: 'json'};

export {
  homePorts, speciesCatalog, targets, primaryStrategies, searchMethods, bestBetGrounds, speciesExtra,
  lookalikes, audiencePlaybook, speciesDrivers, portAliases, speciesSynonyms, mpaNotice, protectedAreas, publicPiers, publicGrounds,
  datedRules, protectedSpecies, speciesKb, launchCatalog, portAccessCatalog,
};

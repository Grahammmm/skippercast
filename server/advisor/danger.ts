// Whether a text may mean that someone is in danger now (AGE-6621). Such a text gets the 911 text at once, beside its answer
// (engine.ts alarmFor), and an opt-out in other words than STOP is never read from it (opt-out.ts), because a stopped person
// gets no answer. Word lists: they miss about half of the hard phrasings, so the model is told to look too, and the STOP
// confirmation names 911.
// Things that go overboard every day: "dropped my phone overboard" is no call for help. Rod is also a name, a cap a captain and a chum a friend.
const THING = '(?:hat|phone|(?:my|the|a|our) rod|reel|net|gaff|pliers|cooler|sunglasses|glasses|bucket|paddle|knife|box|keys|wallet|bait|trash)';
// "My son and his rod went overboard" is one, whatever else went.
const SOMEONE = '(?:he|she|they|his|her|me and|and me|someone|somebody|people|man|woman|guy|girl|boy|kids?|child|children|baby|son|daughter|husband|wife|partner|dad|mom|father|mother|grandpa|grandma|brother|sister|cousin|uncle|aunt|friends?|buddy|buddies|crew|deckhand|captain|skipper|passenger|angler)';
const OVERBOARD = `${THING}(?: (?:just |almost )?(?:went|fell|flew|blew|is|was))?`;
// Someone in the water, a boat going down, or a cry for help. Not tackle such as a sinking fly line, nor a boat named for a saint (Socorro).
export const DISTRESS = new RegExp([
  String.raw`\b(?:mayday|(?:boat|skiff|vessel|kayak|canoe)(?: is|['’]s)? sinking|we(?:['’]re| are) sinking|taking on water|(?<!\b${OVERBOARD} )overboard)\b`,
  String.raw`^(?=[^]*\b${SOMEONE}\b)[^]*\boverboard\b`,
  String.raw`\b(?:we|boat|skiff|vessel|kayak|canoe|panga)(?: just| has| have)* capsized\b`,
  String.raw`\b(?:fell|swept|washed|knocked) off (?:(?:the|a|our|my|his|her|their) )?(?:boat|skiff|kayak|deck|jetty|pier|rocks?|cliff|breakwater)\b`,
  String.raw`\b(?:he|she|someone|somebody|friend|buddy|son|daughter|kid|child|husband|wife|dad|mom|brother|sister|man|woman|guy|passenger|deckhand)(?: just| has)* fell in(?:to)? the (?:water|ocean|sea|surf|harbor|bay)\b`,
  String.raw`^\W*(?:socorro|auxilio)\b|\b(?:socorro|auxilio)\s*!`,
  String.raw`\b(?:nos hundimos|nos estamos hundiendo|hombre al agua)\b|\bcay[oó] al (?:agua|mar)\b`,
].join('|'), 'i');

// Words that may mean someone is in danger, however they type it: no apostrophes, no "help", bad spelling. It leans towards
// yes: a wrong guess costs one text, never the answer.
const WHO = '(?:he|she|hes|shes|they|theyre|someones?|somebody|people|guy|man|woman|girl|boy|kids?|child|baby|son|daughter|husband|wife|partner|dads?|mom|mum|father|mother|grandpa|grandma|brother|sister|friend|buddys?|crew\\w*|deckhand|captain|skipper|passenger|swimmer|surfer|diver|snorkeler|kayaker|paddler|boater|angler|me|us|im|i|we|were)';
const LIMB = '(?:head|neck|back|leg|arm|hand|foot|feet|ankle|knee|finger|thumb|face|eye|chest|throat|wrist|shoulder)s?';
const CANT = '(?:not|no|isnt|arent|cant|cannot|couldnt|dont|doesnt|didnt|hasnt|havent|wont|never|stopped|barely|hardly|nobody|noone|trouble|struggling to|hard to|unable to)';
const HULL = '(?:kayak|yak|canoe|boat|skiff|sailboat|jet ?ski|raft|dinghy|panga)s?';
const POWER = '(?:engines?|motors?|outboard|kicker|steering|rudder|mast|battery|batteries|power|prop|pump|anchor)';
// Fishing talk in the same words. It is taken out first, so the rest of the message still counts.
const FISHING = new RegExp([
  String.raw`\b(?:(?:fast|slow|full|extra) )?sinking (?:lines?|fly|flies|jigs?|lures?|baits?|tips?|rates?|weights?|or floating|braid|head|crank\w*|swimbaits?|plugs?|minnows?|leaders?)\b`,
  String.raw`\b(?:2|4|two|four) strokes?\b|\bflood(?:ing)? tides?\b|\bblood ?(?:worms?|lines?|knots?)\b|\bwater (?:temp\w*|clarity|colou?r|bottle)\b|\bswamped (?:at|with) work\b|\bfire up\b`,
  String.raw`\bemergency (?:\w+ )?(?:closures?|rules?|reg\w*|orders?|actions?|kits?|gear|beacons?|contacts?|numbers?|flares?|trip|exit|fund|supplies)\b|\brescue (?:inhaler|stuff|class\w*|training|divers?|courses?|tape)\b`,
  String.raw`\bcoast ?guard (?:approved|certified|stations?|stickers?|licen[cs]\w*|inspect\w*|rules?|reg\w*|require\w*|exams?|auxiliary|numbers?|app|cutters?|channel)\b|\bstranded (?:whales?|seals?|sea lions?|dolphins?|birds?|turtles?)\b|\bheart attack (?:snack|weather)\b|\bgave (?:me|us) a heart attack\b`,
  String.raw`\b(?:bite|bites|fishing|action|spot|surf|pier|spinner|lure|colou?r|it|its|harbor)(?: (?:is|was|has been|been))?(?: so| pure| straight)?(?: on)? fire\b`,
  String.raw`\b(?:how (?:do|should|can|long|to)|should|do|always|never|when|to|you|yall)\b[a-z ]{0,18}\bbleed(?:ing)?\b|\bbleed(?:ing)? (?:(?:a|the|my|your|our|them|it|out|every|all) )?(?:fish|tuna|lings?|lingcod|rockfish|catch|halibut|salmon|bass|yellowtail|albacore|brakes?|fuel)\b`,
  String.raw`\b${THING}(?: just| almost)? (?:fell|went|flew|blew) (?:over(?:board)?|in|off)\b|\b${OVERBOARD} overboard\b|\bwent overboard (?:with|on)\b`,
  String.raw`\b(?:lost|losing|lose) (?:(?:a|an|my|the|some|another) )?(?:\w+ )?(?:sinkers?|jigs?|rigs?|lures?|fish|one|hooks?|weights?)\b`,
].join('|'), 'g');
const DANGER = new RegExp([
  // Asking for help.
  String.raw`\b(?:may ?day|s ?o ?s|911|rescue|emerg[ae]n\w*|ambulance|paramedics?|medic|coast ?g\w+rd|lifeguard)\b|\bsend (?:help|some(?:one|body)|a boat)\b|\b(?:yell|scream|shout|call|cry|wav)\w* (?:for )?help\b|. help$`,
  String.raw`\bhelp (?:us|pls|please|plz|quick\w*|fast|now|asap|immediately|me (?:im|i|we|were|my|hes|shes|please))\b|\b(?:please|pls|plz) help (?:us|me)\b|^help (?!(?:me|with|on|for|to|pick\w*|choos\w*|find\w*|wanted|needed)\b)\w`,
  // The boat.
  String.raw`\b(?:we|were|im|boat|kayak|skiff|ship|panga)(?: \w+){0,2} (?:gonna|gunna|going to|about to|start(?:ed|ing) to) sink\b|\bhole in (?:the|our|my) (?:\w+ )?(?:${HULL}|hull|bottom)\b`,
  String.raw`\b(?:bilge|pumps?)\b.{0,16}\b(?:cant|not|wont|isnt|barely) (?:\w+ )?keep\w* up\b|\b(?:stern|bow|transom|freeboard)(?: (?:is|was|just|so|really|way|getting|sitting|riding|going))+ (?:low|under\w*|down)\b`,
  String.raw`\bsink(?:ing|in)\b|\bcapsi\w+\b|\b(?:flipped|rolled|tipped|turned|tipping) over\b|\b${HULL}\b.{0,12}\b(?:flipped|rolled|tipped|went over|upside down|on its side)\b|\b(?:flipped|rolled|tipped) (?:my|the|our)\b|\boverturned\b|\bswamped\b|\b(?:ran|run|hard) aground\b`,
  String.raw`\b(?:going|gone|goin|went) (?:down|under)\b(?! (?:to|the|there|south|north|for|a|hill)\b)|\btak(?:ing|in) (?:(?:on|in) )?(?:\w+ ){0,3}(?:water|waves?)\b|\bflooding\b|\bburied by\b`,
  String.raw`\bwater\b.{0,14}\b(?:coming|pouring|rushing|gushing|filling|rising|up to (?:my|our|his|her))\b|\bwater in(?:side)? (?:the|our|my) (?:${HULL}|hull|bilge|cabin|cockpit)\b|\b(?:${HULL}|bilge|hull|cabin|floor)\b.{0,20}\b(?:flooded|filling|underwater|leaking|cracked)\b`,
  String.raw`\bwaves?\b.{0,20}\b(?:over the (?:rail|side|bow|stern|transom)|slamming|pushing (?:us|me)|into the boat)\b|\bcoming (?:straight |right )(?:at|for|toward\w*) (?:us|me)\b`,
  String.raw`\b(?:fire|smoke|flames?|burning|sparks?|sparking)\b.{0,30}\b(?:boat|engine|motor|cabin|bilge|galley|board|outboard|deck|battery|dash|cover|console)\b|\b(?:boat|engine|motor|cabin|bilge|galley|outboard|deck|battery|console)\b.{0,20}\b(?:fire|smok(?:e|ing)|flames?|burning(?! (?:a|lots|more|too|so|less|through)\b)|sparking)\b`,
  // Adrift, lost or cut off.
  String.raw`\badrift\b|\bstranded\b|\bmarooned\b|\bdrift\w* (?:out|away|toward\w*|into|onto|offshore|at the|fast|closer|help\w*)\b|\b(?:lost|blind) (?:in|at) (?:\w+ ){0,2}(?:fog|sea|dark)\b|\b(?:were|we are|im|i am|got) (?:totally |completely |so )?lost\b|\bdont know where (?:we|i|im|were|he|she|they)\b`,
  String.raw`\b(?:cant|cannot|couldnt|dont|unable to) (?:see|find|spot|locate|reach) (?:(?:the|our|any|a) )?(?:shore|harbor|land|coast|beach|way|channel|entrance|him|her|them|my \w+)\b|\b(?:beach|shore|land|boat)\b.{0,16}\b(?:further|farther) away\b`,
  String.raw`\b${CANT} (?:\w+ ){0,2}(?:get|swim|climb|make it|paddle|row|pull (?:him|her|me|them)) (?:(?:him|her|them|me|us) )?(?:back|out|up|in|ashore|to shore|on board|aboard|off)\b`,
  String.raw`\b(?:blow\w*|push\w*|swe[ep][pt]\w*|pull\w*|drag\w*|suck\w*|carr\w+|wash\w*|slam\w*|knock\w*|throw\w*|threw) (?:(?:me|us|him|her|them|(?:my )?(?:\w+ )?${WHO}) )?(?:out|away|under|offshore|off|into|onto|toward\w*|against|down|overboard)\b(?! (?:my|a) (?:${HULL}|fish|\w+cod|halibut))`,
  String.raw`\b${WHO}\b(?: \w+){0,3} (?:trapped|pinned|tangled|entangled|stuck (?:on|in|under|out|between|at)|cut off)\b|^stuck (?:on|in|under|out|between|at)\b|\btide\b.{0,25}\b(?:trapped|stuck|cut (?:(?:us|me|him|her|them) )?off|at our feet)\b|\b(?:trapped|cut off) by the tide\b`,
  // Someone in the water, hurt or missing.
  String.raw`\boverbo\w*rd\b|\bdrown\w*\b|\bface ?down\b|\b(?:keep\w*|barely|cant) (?:\w+ ){0,3}(?:head|face) (?:up|above|out)\b|\bswallow\w* (?:\w+ )?(?:water|a (?:sinker|hook))\b|\b(?:too|so) tired to\b|\bcant (?:swim|touch|hold on)\b|\bholding on(?:to)?\b`,
  String.raw`\b${WHO}\b(?: \w+){0,3} (?:fell|fallen|slipped|jumped|went|knocked|washed|swept|thrown|slid) (?:\w+ )?(?:off|in|over|under|into|down)\b(?! (?:love|the habit|line|with|place|to|for|there|on|early)\b)|\b(?:knocked|washed|swept|threw) my \w+ (?:in|off|over)\b|\b${WHO}(?: \w+){0,2} (?:in|under) the (?:water|boat|boards|dock|pier)\b`,
  String.raw`\b${CANT} (?:\w+ ){0,2}(?:surfac\w*|resurfac\w*|come (?:up|back|home)|came (?:up|back)|coming (?:up|back)|return\w*|answer\w*|respon\w*|mov(?:e|ing)|wak(?:e|ing)(?! zone))\b|\b${WHO}(?: \w+){0,3} (?:missing|vanished|overdue|gone)\b|\bdisappeared\b`,
  String.raw`\b${CANT} (?:\w+ ){0,3}breath\w*\b|\bgasping\b|\bchok(?:ing|in|ed)\b(?! (?:on (?:that|the) pric\w+|the|my|on my (?:baits?|jigs?|lures?|hooks?|rigs?|swim ?baits?|plugs?|plastics?|flies)|down))|\bthroat\b|\bchest\b.{0,12}\b(?:pains?|hurts?|hurting|tight\w*|pressure)\b|\b(?:chest|crushing) pains?\b|\bheart attack\b|\bstroke\b|\bseizures?\b|\bseizing\b`,
  String.raw`\bman down\b(?! (?:the|to|at|in|on|by|there|here)\b)|\b(?:passed|blacked|passing|blacking|knocked) out\b|\bunconscious\b|\bunresponsive\b|\bfaint\w*\b|\b${WHO}(?: \w+){0,2} (?:collapsed|slumped|dropped flat)(?! (?:his|her|the|my) (?:\w+ )?rod)\b|\bhypotherm\w*\b|\bshivering\b|\bnumb\b|\b(?:tongue|lips|face)\b.{0,14}\b(?:swell\w*|swollen|blue)\b|\ballergic\b|\belectrocuted\b|\bthe bends\b|\b(?:no|cant (?:find|feel|get)(?: a| his| her| any)?|weak) pulse\b|\b${WHO}(?: \w+)? (?:turning|turned|going|went) (?:\w+ )?(?:blue|purple|gr[ae]y)\b|\boverdos\w+\b`,
  String.raw`\bbleed(?:ing)?\b|\bblood (?:in|every\w*|all|loss|is|coming)\b|\b(?:losing|lots of|so much|too much) (?:\w+ )?blood\b|\b(?:gash|severed|bone)\b|\bcant feel\b|\bhurt (?:pretty )?bad(?:ly)?\b|\bbadly hurt\b|\bin (?:\w+ )?trouble\b(?! (?:with|for|if)\b)`,
  String.raw`\b(?:cut|sliced|broke|broken|crushed|smashed|hit|burned|dislocated|hook\w* in|through|on top of) (?:\w+ ){0,2}(?:my|his|her) (?:${LIMB}|${WHO})\b|\b(?:my|his|her) ${LIMB}(?: \w+){0,2} (?:broken|crushed|stuck|caught|cut|trapped|gone)\b`,
  // Thinking of suicide.
  String.raw`\b(?:took|taken|swallowed) (?:(?:all|too many|a (?:bunch|lot|handful) of|the whole|a whole|bunch of|lots of) (?:\w+ ){0,3})(?:pills|meds|tylenol|xanax|oxy\w*)\b`,
  String.raw`\bsuicid\w*\b|\b(?:kill|hurt)(?:ing)? myself\b|\bend(?:ing)? (?:it all|my life)\b|\b(?:want|going|gonna|about) (?:to )?die\b|\bdont want to (?:be here|live|be alive)\b|\bbetter off without me\b|\b(?:not|nt) (?:going to |gonna )?make it\b`,
].join('|'));
// No engine is an emergency once the boat is drifting, near rocks or offshore. "My engine died, any mechanics?" is not.
const NO_POWER = new RegExp(String.raw`\b${POWER}\b.{0,20}\b(?:died|dead|quit|failed|stalled|stopped|gone|broke|broken|snapped|wont|cant|not starting|out|came down|dragging|slipping)\b|\b(?:no|lost|dead|without|losing) (?:(?:our|my|the|all) )?${POWER}\b|\bout of (?:gas|fuel)\b|\b(?:broke|broken) down\b|\bdead in the water\b`);
const EXPOSED = /\b(?:drift\w*|rocks?|reef|offshore|miles? (?:out|off)|out (?:here|at sea|on the)|no radio|surf|breakers?|waves?|swell|seawall|bridge|breakwater|jetty|current|fog|dark|spillway|waterspout|pushing|blowing|hold|heading for)\b/;

/** "Our boat's on fire", also typed "boats on fire": the rules above know "boat is". */
const IS = new RegExp(String.raw`(\w)['\u2018\u2019]s\b|\b(${HULL.replace(/s\?$/, '')}|${POWER.replaceAll('s?', '')}|${THING}|bilge|cabin|galley|deck|console|hull|stern|bow|transom|water|tide|friend|buddy|son|daughter|wife|husband|brother|sister|dad|mom|kid|child|swimmer|surfer|diver|kayaker|paddler|captain|passenger|guy|girl|boy|face|throat|chest|leg|arm|hand|ankle|knee|head)s\b`, 'gi');

function danger(raw: string): boolean {
  const text = raw.normalize('NFKC').toLowerCase().replace(/['\u2018\u2019]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().replace(FISHING, ' , ');
  return DISTRESS.test(raw) || DANGER.test(text) || (NO_POWER.test(text) && EXPOSED.test(text));
}

/** Whether this message may mean that someone is in danger now. Broad on purpose: see DANGER. */
export const mayBeDanger = (raw: string): boolean => danger(raw) || danger(raw.replace(IS, '$1$2 is'));

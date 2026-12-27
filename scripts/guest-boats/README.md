# Charter guide

No individual boat is public. On December 22, 2026 the owner decided to take down all 33 boat profiles until each boat's owner approves in writing (AGE-5688). `charterPages` builds what visitors see: one page of local contacts per port and a list of ports. A contact is a landing, an operator or the harbor. Do not list a single boat, or a business that shares a withheld boat's name.

- `list.json`, `art/`, `day.js` and the older calculator diffs stay here as the source of the withheld profiles. The build does not read them. `boatPages` renders them in memory for tests and private drafts only.
- Earlier Port modules named one boat per port. `withholdBoats` in `scripts/guest-editions.mjs` removes those names and keeps each address working for open tabs.
- An earlier boat link can still open a charter page with a party or a chosen boat in its address. `charters.js` takes those out and keeps the outing. When you change that file, keep its published version as a diff, like the older sheets.
- **Share guide** on these pages hands on the plain page address and nothing else, and says so. Never add a trip, date or group to it. When the address holds a departure still to come, for that port and a fish it has, the page also points to Trip. Trip has its own Share, which lists the choices a friend will see.
- To publish a boat, record its owner's written approval first. Then add that one profile in a reviewed change, with its test. There is no switch.
- A browser that already saved a page, picture or script can still show it until its own copy expires or the app updates. A release cannot recall those copies.

The rest of this page describes the withheld profiles.

# Charter trip examples

Each listing names its actual departure town.

The December 17, 2026 edition pairs 33 reviewed illustrations with the public programs listed in `list.json`. The art check required two reference hashes, a passing review of at least 8/10 for each category, an exact render hash and a matching vessel name. The two WebP sizes are derived from that render. The public bundle contains only the display images. The generator checks the display hashes and rejects unknown ports and ambiguous IDs.

Each trip example is an array of four integers, in order.

1. Day in December 2026 on the operator’s published schedule
2. Departure in local minutes since midnight
3. Total minutes away from the dock
4. Example adult price in US cents

Review the booking link on that record before changing a price. The schedule and the example date must agree. The optional Morro Bay Landing gear rates come from [the landing’s program page](https://morrobaylanding.com/services-sportfishing/). These estimates exclude anything the user has not selected. Once an example's day is over in California, the page marks its fare as past. Keep the order of the examples: shared links carry their position. Remove an example when it no longer serves as a useful reference. The quote calculator remains available without a price. The passenger limit on a particular trip can differ from the vessel capacity.

No tracking, inventory feed or operator messages are involved. Shared links can carry public choices and a ride-time assumption. An entered quote and selected questions stay on the device. Fleet totals and seasonal summaries belong on Port, separate from the individual boats.

## Comparing a group

The estimate uses the selected sample's hours and fare together. Each card lists the day of the example, which can differ from the visitor's planned departure. A group quote enters the total once. A ticket enters once per adult. Rental quantities are per item, and other costs are a single group amount. Public links retain the chosen example and public group options. They exclude typed dollar amounts, access questions and the departure that led to the boat.

Capacity references were checked Dec 17, 2026. Each source is the operator page in the corresponding boat record, linked from Trip options.

- Endeavor 40, Avenger 49, City of Long Beach 80, Flying Fish 25, Port San Luis Patriot 39, Newport Patriot 76, Rita G six-hour example 25 and Sunny Day 4.
- Starfire limits trips to 25 even though the vessel carries more. Black Pearl lists 22–25 on full days and longer trips. The ten-hour example uses 25 as the estimate ceiling.
- Bent Rod lists 6 on six- or eight-hour trips, 5 on ten-hour trips and 4 on twelve-hour trips.

These are ceilings for estimates. The operator must confirm the actual limit and remaining seats. On boats without a checked ceiling, the two-digit field limit is only an input bound. Refresh operator references before raising a ceiling.

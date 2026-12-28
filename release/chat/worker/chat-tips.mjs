// The model selects ideas using the question and dated trip. The Worker
// owns every sentence. A different phrasing of a sailing direction, medical
// dose or keep verdict must never become a tip by slipping past a word list.
const tips={
  rocky_jig:['For rocky ground, try a jig near the bottom.',
    'Para fondos rocosos, prueba un jig cerca del fondo.'],
  jig_weight:['Match jig weight to the current and depth.',
    'Ajusta el peso del jig a la corriente y la profundidad.'],
  jig_retrieve:['Try a slow lift and pause, then vary the pause between lifts.',
    'Prueba subir el jig despacio y haz una pausa. Varía la duración de la pausa.'],
  circle_hook:['A size 2 circle hook can suit small bait.',
    'Un anzuelo circular del número 2 puede servir para carnada pequeña.'],
  bait_hook:['Match the hook to the bait and leave the point exposed.',
    'Elige el anzuelo según la carnada y deja la punta al descubierto.'],
  line_tight:['Keep the line tight and watch the rod tip.',
    'Mantén la línea tensa y observa la punta de la caña.'],
  leader_wear:['Feel the leader for rough spots and replace it if it’s frayed.',
    'Revisa si el bajo de línea tiene partes ásperas y cámbialo si está desgastado.'],
  knot_check:['Wet the knot, tighten it slowly and test the connection before casting.',
    'Moja el nudo, apriétalo despacio y prueba la unión antes de lanzar.'],
  tackle_target:['Choose tackle for your target fish and check the line rating on your rod.',
    'Elige el equipo según el pez que buscas y revisa la resistencia de línea indicada en la caña.'],
  lure_size:['Start with a lure close to the size of the baitfish you can see.',
    'Prueba un señuelo de tamaño parecido al de los peces pequeños que veas.'],
  kelp_lure:['Try a weedless soft plastic to reduce snags in kelp.',
    'Prueba un señuelo blando con montaje antienganche para pescar entre algas.'],
  sandy_surf:['For sandy beaches, try a small grub or a sand crab on a sliding sinker rig.',
    'En playas de arena, prueba un señuelo tipo grub o un cangrejo de arena con plomada corrediza.'],
  shore_access:['Check public access, posted hours, tide changes and local closures for the spot you picked.',
    'Comprueba el acceso público, los horarios, las mareas y los cierres locales del lugar que elegiste.'],
  pier_gear:['For a high pier, check whether you’ll need a long-handled or drop net.',
    'En un muelle alto, comprueba si necesitas una red de mango largo o una red de izado.'],
  charter_packing:['Ask the crew what tackle, bait and rental gear the trip includes.',
    'Pregunta a la tripulación qué aparejos, carnada y equipo de alquiler incluye la salida.'],
  kayak_gear:['Check your life jacket fit with your paddling layers on and secure loose gear.',
    'Comprueba el ajuste del chaleco salvavidas con la ropa de remo puesta y sujeta el equipo suelto.'],
  dive_buddy:['Review your buddy plan and local dive restrictions with a qualified dive professional.',
    'Revisa el plan con tu compañero y las restricciones locales con un profesional de buceo.'],
  layers:['Pack a warm layer, a windproof shell and dry clothes for the return.',
    'Lleva una capa de abrigo, una chaqueta cortavientos y ropa seca para el regreso.'],
  signal_gear:['Include a whistle with your safety gear.',
    'Incluye un silbato en el equipo de seguridad.'],
  trip_plan:['Share your trip plan and expected return time with someone on shore.',
    'Comparte tu plan y la hora prevista de regreso con alguien en tierra.'],
  return_window:['Compare the forecast at departure and on your return, including the wind gusts.',
    'Compara el pronóstico de salida y regreso, incluidas las ráfagas de viento.'],
  forecast_check:['Check the latest marine warnings and local conditions before your trip.',
    'Revisa los avisos marítimos y las condiciones locales antes de tu salida.'],
  tide_check:['Compare the tide times with the hours you plan to fish.',
    'Compara los horarios de las mareas con las horas en que piensas pescar.'],
  spot_compare:['Compare public access, shoreline type and the forecast at the spots you’re considering.',
    'Compara el acceso público, el tipo de costa y el pronóstico de los lugares que estás considerando.'],
  fish_markings:['Compare the fin shape, tail and markings with a fish identification guide.',
    'Compara la forma de las aletas, la cola y las marcas con una guía de identificación de peces.'],
  id_photo:['For a second look, use a clear side view of the whole fish without people or location details.',
    'Para otra opinión, usa una foto lateral del pez entero sin personas ni detalles de ubicación.'],
  release_gear:['Have pliers and a dehooking tool ready before you cast.',
    'Ten a mano pinzas y un desanzuelador antes de lanzar.'],
  drift_courtesy:['“Boat near our drift, could you please give us extra room? Thanks.”',
    '«Embarcación junto a nosotros, ¿nos podrían dar un poco más de espacio? Gracias».'],
  yellowtail_collars:['For yellowtail collars, try lemon and a light brush of oil.',
    'Para los cuellos de jurel, prueba un poco de limón y una pincelada de aceite.'],
  // From NOAA: tidesandcurrents.noaa.gov/faq.html and /datum_options.html
  tide_accuracy:['Tide tables predict only the pull of the moon and sun. Wind, rain and runoff can raise, lower or delay the real water.',
    'Las tablas de mareas solo predicen el efecto de la luna y el sol. El viento, la lluvia y los ríos crecidos pueden subir, bajar o retrasar el agua.'],
  king_tides:['King tides come six to eight times a year, when a new or full moon is also close to Earth. Highs run higher and lows run lower. On the West Coast the biggest fall near the summer and winter solstices.',
    'Las mareas rey ocurren de seis a ocho veces al año, cuando la luna nueva o llena está más cerca de la Tierra. La pleamar sube más y la bajamar baja más. En la costa oeste, las mayores llegan cerca de los solsticios de verano e invierno.'],
  tide_heights:['Tide heights are measured from the average of each day’s lowest tide. A minus tide drops below that. Land maps use a different zero.',
    'La altura de la marea se mide desde el promedio de la bajamar más baja de cada día. Una marea negativa queda por debajo. Los mapas de tierra usan otro cero.'],
  tide_currents:['Slack water often doesn’t match high or low tide. Look up NOAA’s current predictions for your harbor or channel.',
    'Muchas veces el agua sigue corriendo durante la pleamar y la bajamar. Busca las predicciones de corrientes de NOAA para tu puerto o canal.'],
  // From the National Weather Service: weather.gov/wrn/rip-currents-sm
  rip_currents:['A rip current is a strong, narrow flow of water moving away from shore. It can carry off even a strong swimmer. Swim near a lifeguard and check the surf forecast first.',
    'Una corriente de resaca es un flujo de agua fuerte y estrecho que se aleja de la orilla. Puede arrastrar incluso a un buen nadador. Nada cerca de un socorrista y revisa antes el pronóstico de oleaje.'],
  // From CDFW Ask Marine: select-species-of-interest-sharks-how-common-are-
  // shark-interactions-with-humans. Grunion: Fishing/Ocean/Grunion, Natural History
  shark_risk:['CDFW calls shark bites in California extremely rare. It has recorded more than 200 incidents of any kind since 1950.',
    'CDFW considera que las mordeduras de tiburón son extremadamente raras en California. Ha registrado más de 200 incidentes de todo tipo desde 1950.'],
  grunion_runs:['Grunion come ashore after high tide in spring and summer, for four nights starting on the night of a new or full moon. CDFW posts a schedule, but nobody can promise when or where. Check its current rules before touching any.',
    'El grunion sale a la playa en primavera y verano, después de la pleamar, durante cuatro noches a partir de la noche de luna nueva o llena. CDFW publica un calendario, pero nadie puede prometer cuándo ni dónde. Consulta sus reglas vigentes antes de tocar alguno.'],
  // From CDFW: Groundfish/Rockfish-Barotrauma-and-Descending-Devices
  descending_device:['Fishing for rockfish from a boat? CDFW requires a descending device on board, ready to use. It takes a released fish back down to depth. Rig it before the first drop.',
    '¿Vas a pescar rocote desde una lancha? CDFW exige llevar a bordo un dispositivo de descenso listo para usar. Devuelve a la profundidad el pez que sueltas. Prepáralo antes de empezar.'],
  // Common angler practice, not an official source. Say so where it matters.
  surf_tide:['Many surf anglers look for holes and troughs at low tide, then fish them as the water comes back in.',
    'Muchos pescadores de playa buscan pozas y canales con la marea baja y luego pescan ahí cuando el agua vuelve a subir.'],
  pier_bait:['Squid, anchovy and mussel are common pier baits. Ask a local bait shop what’s working this week.',
    'El calamar, la anchoveta y el mejillón son carnadas comunes en los muelles. Pregunta en una tienda local qué funciona esta semana.'],
  bait_shop:['Local tackle shops and many sportfishing landings sell bait. Call first, because the supply changes daily.',
    'Las tiendas de pesca y muchas empresas de salidas de pesca venden carnada. Llama antes, porque la oferta cambia cada día.'],
  first_trip:['For a first trip, a half-day boat from a local landing is an easy start. Ask about rental gear and what’s biting.',
    'Para una primera salida, un viaje de medio día en un barco de pesca local es un buen comienzo. Pregunta por el alquiler de equipo y qué está picando.'],
  family_pier:['For a first outing with kids, look for a pier with railings, restrooms and bait nearby. Bring a life jacket for each small child.',
    'Para una primera salida con niños, busca un muelle con barandas, baños y carnada cerca. Lleva un chaleco salvavidas para cada niño pequeño.'],
  launch_ramp:['Ask the harbor office about ramp hours, parking fees and closures before you tow.',
    'Antes de remolcar, pregunta en la oficina del puerto por los horarios de la rampa, el costo del estacionamiento y los cierres.'],
  harbor_structure:['Around a harbor, try pilings, rock edges and drop-offs. Leave room for passing boats.',
    'En un puerto, prueba junto a los pilotes, los bordes de roca y los cambios de profundidad. Deja espacio para las lanchas que pasan.'],
  drop_shot:['A drop-shot rig holds a small bait just off the bottom. Try it for bass and halibut around harbors.',
    'El montaje drop-shot mantiene una carnada pequeña justo encima del fondo. Pruébalo para cabrilla y lenguado cerca de los puertos.']
};

export const tipIds=Object.keys(tips);
export function tipReply(answer){
  const {kind,first,second,language}=answer;
  const valid=id=>typeof id==='string' && Object.hasOwn(tips,id);
  if(kind!=='tips' || Object.keys(answer).length!==4 || !valid(first) ||
    (second!=='none' && (!valid(second) || second===first)) || !['en','es'].includes(language))return;
  const index=Number(language==='es');
  const sentences=[tips[first][index]];
  if(second!=='none')sentences.push(tips[second][index]);
  return {kind,text:sentences.join(' ')};
}

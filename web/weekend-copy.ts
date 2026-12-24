// Every word of the Thursday weekend letter (K-19): the box in the account panel (dist/account.js), the letter itself (server/weekend-letter.ts)
// and the page behind its unsubscribe link (server/routes/weekend.ts), in both languages. Nothing is sent until Graham has said yes to exactly these
// words: change one, and the letters wait for his yes again (server/weekend.ts, templateNow).
//
// The letter knows nobody's boat or limits, so no sentence here may judge the weekend: numbers, times, sources and what is officially posted.
//
// Erasable syntax only: Node tests import this file by type stripping.

/** Changes with `box`, `note` or anything else somebody agrees to. It is stored with each tick, beside the words themselves. */
export const WEEKEND_VERSION = 'weekend-1';

const en = {
  panel: {
    head: 'Weekend outlook',
    box: 'Email me the weekend outlook on Thursdays',
    note: 'One email each Thursday in season: posted warnings first, then the forecast numbers for your port from Friday evening to Sunday. When we have something for sale, one line says so. Every email has a link to stop it.',
    port: 'Port',
    choose: 'Choose a port',
    save: 'Save',
    saving: 'Saving…',
    on: (port: string) => `Saved. The outlook for ${port} comes on Thursdays in season.`,
    off: 'Saved. You get no weekend outlook.',
    pick: 'Choose a port first.',
    failed: "We couldn't save that. Try again in a minute.",
    changed: 'These words have changed. Reload this page to read them.',
    unsubscribed: 'This address was taken off by the link in a weekend outlook, so we send it no more of them. To get the outlook again, add another address above.',
  },
  mail: {
    subject: (port: string, days: string) => `Weekend outlook for ${port}, ${days}`,
    warned: (what: string, port: string, days: string) => `${what}: weekend outlook for ${port}, ${days}`,
    restriction: 'Coast Guard entrance restriction',
    posted: (what: string, span: string) => `NWS has posted: ${what}${span}.`,
    from: (when: string) => ` from ${when}`,
    until: (when: string) => ` until ${when}`,
    unreadable: 'a notice we could not read',
    none: (when: string) => `At ${when} NWS had no warning or advisory posted for this water.`,
    alertSource: (when: string) => `Source: National Weather Service, read ${when}.`,
    guardSource: 'Source: Coast Guard bar report, published by NWS Portland.',
    counts: 'The forecast numbers below can be lower than what is posted. What is posted counts.',
    numbers: (water: string) => `Forecast numbers, ${water}`,
    parts: {evening: '5 pm to midnight', morning: 'midnight to noon', afternoon: 'noon to midnight'},
    columns: {when: 'When', wind: 'Wind, kt', gust: 'Gusts, kt', sea: 'Seas, ft', period: 'Period, s'},
    line: (when: string, wind: string, gust: string, sea: string, period: string | null) => `${when}: wind ${wind} kt, gusts ${gust} kt, seas ${sea} ft${period === null ? '' : ` at ${period} s`}`,
    missing: (hours: string) => `No complete forecast for these hours: ${hours}.`,
    range: 'Two numbers are the lowest and the highest of those hours. Each hour is the higher of two forecasts.',
    windSource: (when: string) => `Wind and gusts: NOAA and the European Centre for Medium-Range Weather Forecasts, forecast of ${when}.`,
    seaSource: (when: string) => `Seas and period: the wave forecasts of the same two, forecast of ${when}.`,
    unseen: 'Fog and thunderstorms are left out of this letter.',
    limits: "We don't know your boat or your limits, and a warning can come after this letter, so read the NWS marine forecast before you go:",
    offer: 'On sale now: SkipperCast watches a saved trip against your own limits. Save a trip to see the offer:',
    pacific: 'All times are Pacific.',
    stop: '',
  },
  leave: {
    heading: 'Stop the weekend outlook',
    question: 'Stop the Thursday weekend outlook to this address? Trip messages and sign-in links still come.',
    button: 'Stop it',
    done: 'Done. This address gets no more weekend outlooks. Trip messages and sign-in links still come.',
    badLink: 'This link is not complete. Open it from the email again, or untick the box in your account.',
    failed: "We couldn't store that. Try the link again in a minute.",
  },
};
export type WeekendCopy = typeof en;
const es: WeekendCopy = {
  panel: {
    head: 'Pronóstico del fin de semana',
    box: 'Envíenme el pronóstico del fin de semana los jueves',
    note: 'Un correo cada jueves de la temporada: primero los avisos publicados y luego los números del pronóstico para tu puerto, del viernes por la tarde al domingo. Si tenemos algo a la venta, una línea lo dice. Cada correo trae un enlace para dejar de recibirlo.',
    port: 'Puerto',
    choose: 'Elige un puerto',
    save: 'Guardar',
    saving: 'Guardando…',
    on: port => `Guardado. El pronóstico para ${port} llega los jueves de la temporada.`,
    off: 'Guardado. No recibes el pronóstico del fin de semana.',
    pick: 'Primero elige un puerto.',
    failed: 'No pudimos guardarlo. Inténtalo otra vez en un minuto.',
    changed: 'Este texto ha cambiado. Recarga la página para leerlo.',
    unsubscribed: 'Esta dirección se dio de baja con el enlace de un pronóstico del fin de semana, así que ya no le enviamos ninguno. Para recibirlo otra vez, agrega otra dirección arriba.',
  },
  mail: {
    subject: (port, days) => `Pronóstico del fin de semana para ${port}, ${days}`,
    warned: (what, port, days) => `${what}: pronóstico del fin de semana para ${port}, ${days}`,
    restriction: 'Restricción de la Guardia Costera en la entrada',
    posted: (what, span) => `El NWS tiene publicado: ${what}${span}.`,
    from: when => ` desde ${when}`,
    until: when => ` hasta ${when}`,
    unreadable: 'un aviso que no pudimos leer',
    none: when => `A la hora de esta lectura (${when}) el NWS no tenía ningún aviso publicado para estas aguas.`,
    alertSource: when => `Fuente: Servicio Meteorológico Nacional (NWS), leído ${when}. Los nombres de los avisos están en inglés.`,
    guardSource: 'Fuente: informe de barra de la Guardia Costera, publicado por NWS Portland.',
    counts: 'Los números del pronóstico de abajo pueden ser más bajos que lo publicado. Lo publicado es lo que cuenta.',
    numbers: water => `Números del pronóstico, ${water}`,
    parts: {evening: 'de 5 p. m. a medianoche', morning: 'de medianoche a mediodía', afternoon: 'de mediodía a medianoche'},
    columns: {when: 'Cuándo', wind: 'Viento, kt', gust: 'Ráfagas, kt', sea: 'Mar, pies', period: 'Periodo, s'},
    line: (when, wind, gust, sea, period) => `${when}: viento ${wind} kt, ráfagas ${gust} kt, mar ${sea} pies${period === null ? '' : ` a ${period} s`}`,
    missing: hours => `Sin pronóstico completo para estas horas: ${hours}.`,
    range: 'Dos números son el más bajo y el más alto de esas horas. Cada hora es el número más alto de dos pronósticos.',
    windSource: when => `Viento y ráfagas: NOAA y el Centro Europeo de Previsiones Meteorológicas a Plazo Medio, pronóstico de ${when}.`,
    seaSource: when => `Mar y periodo: los pronósticos de oleaje de los mismos dos, pronóstico de ${when}.`,
    unseen: 'La niebla y las tormentas eléctricas no están en este correo.',
    limits: 'No conocemos tu embarcación ni tus límites, y puede salir un aviso después de este correo, así que lee el pronóstico marino del NWS (en inglés) antes de salir:',
    offer: 'A la venta ahora: SkipperCast compara un viaje guardado con tus propios límites. Guarda un viaje para ver la oferta:',
    pacific: 'Todas las horas son del Pacífico.',
    stop: 'Para dejar de recibir este correo, usa el enlace «Unsubscribe» de abajo.',
  },
  leave: {
    heading: 'Dejar de recibir el pronóstico del fin de semana',
    question: '¿Dejar de enviar a esta dirección el pronóstico de los jueves? Los mensajes de tus viajes y los enlaces para iniciar sesión siguen llegando.',
    button: 'Dejar de recibirlo',
    done: 'Listo. Esta dirección ya no recibe el pronóstico del fin de semana. Los mensajes de tus viajes y los enlaces para iniciar sesión siguen llegando.',
    badLink: 'Este enlace no está completo. Ábrelo otra vez desde el correo o desmarca la casilla en tu cuenta.',
    failed: 'No pudimos guardarlo. Prueba el enlace otra vez en un minuto.',
  },
};
export const WEEKEND_COPY: Readonly<Record<'en' | 'es', WeekendCopy>> = {en, es};
